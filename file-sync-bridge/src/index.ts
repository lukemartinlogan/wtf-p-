/**
 * File Sync Bridge — bidirectional sync between Overleaf MongoDB and disk.
 *
 * Orchestrates:
 * 1. Initial full sync of all projects on startup
 * 2. MongoDB change stream watcher for Overleaf → disk updates
 * 3. Chokidar file watcher for disk → Overleaf updates
 * 4. Redis subscription to `applied-ops` for near-instant flush on edits
 */

import { MongoClient, type Db } from "mongodb";
import { Redis } from "ioredis";
import { initialSync, startChangeStreams } from "./mongo-watcher.js";
import { startFileWatcher } from "./file-importer.js";

const MONGO_URL =
  process.env.MONGO_URL || "mongodb://mongo/sharelatex";
const SYNC_DIR = process.env.SYNC_DIR || "/overleaf-projects";
const DOC_UPDATER_URL = process.env.DOC_UPDATER_URL || "http://localhost:3003";
const REDIS_HOST = process.env.REDIS_HOST || "redis";
const REDIS_PORT = parseInt(process.env.REDIS_PORT || "6379", 10);
const FLUSH_DEBOUNCE_MS = parseInt(process.env.FLUSH_DEBOUNCE_MS || "500", 10);

async function main(): Promise<void> {
  console.log("[bridge] File Sync Bridge starting...");
  console.log(`[bridge] MongoDB: ${MONGO_URL}`);
  console.log(`[bridge] Sync directory: ${SYNC_DIR}`);

  // Connect to MongoDB
  const client = new MongoClient(MONGO_URL);

  try {
    await client.connect();
    console.log("[bridge] Connected to MongoDB");
  } catch (err) {
    console.error("[bridge] Failed to connect to MongoDB:", err);
    process.exit(1);
  }

  const db = client.db();

  // Wait for Overleaf internal services (docstore, filestore) to be ready.
  // They start inside the sharelatex container and may not be up immediately.
  const STARTUP_DELAY_MS = parseInt(process.env.STARTUP_DELAY_MS || "5000", 10);
  console.log(`[bridge] Waiting ${STARTUP_DELAY_MS}ms for Overleaf services...`);
  await new Promise((resolve) => setTimeout(resolve, STARTUP_DELAY_MS));

  // 1. Initial full sync
  try {
    await initialSync(db, SYNC_DIR);
  } catch (err) {
    console.error("[bridge] Initial sync failed:", err);
    // Continue anyway — change stream will catch updates
  }

  // 2. Start MongoDB change stream watchers (Overleaf → disk) with auto-resume
  const changeStreams = startChangeStreams(db, SYNC_DIR);

  // 3. Start file watcher (disk → Overleaf)
  const fileWatcher = startFileWatcher(SYNC_DIR, db);

  // 4. Subscribe to Redis `applied-ops` for near-instant flush on edits.
  //    When a user types in Overleaf, doc-updater publishes to `applied-ops`.
  //    We debounce per project and call flush, which writes to MongoDB,
  //    triggering our change stream → disk export.
  const redisSub = startAppliedOpsSubscription();

  console.log("[bridge] File Sync Bridge running");

  // Graceful shutdown
  async function shutdown(signal: string): Promise<void> {
    console.log(`[bridge] Received ${signal}, shutting down...`);

    try {
      redisSub.close();
    } catch (_) {
      // ignore
    }

    try {
      await changeStreams.close();
    } catch (_) {
      // ignore
    }

    try {
      await fileWatcher.close();
    } catch (_) {
      // ignore
    }

    try {
      await client.close();
    } catch (_) {
      // ignore
    }

    process.exit(0);
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

/**
 * Subscribe to Overleaf's `applied-ops` Redis channel for near-instant sync.
 *
 * When a user edits a document in Overleaf, doc-updater applies the OT
 * operation and publishes to the `applied-ops` channel. We use this as a
 * trigger to flush the project's docs from doc-updater to MongoDB, which
 * in turn fires our change stream and syncs to disk.
 *
 * Debounces per project (500ms default) so rapid keystrokes don't cause
 * excessive flush calls.
 */
function startAppliedOpsSubscription(): { close: () => void } {
  const redis = new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: true });
  const flushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  redis.on("error", (err: Error) => {
    console.warn("[applied-ops] Redis error:", err.message);
  });

  redis.subscribe("applied-ops", (err) => {
    if (err) {
      console.error("[applied-ops] Failed to subscribe:", err);
      return;
    }
    console.log(`[applied-ops] Subscribed to applied-ops channel (flush debounce: ${FLUSH_DEBOUNCE_MS}ms)`);
  });

  redis.on("message", (_channel: string, message: string) => {
    try {
      const data = JSON.parse(message);
      const projectId = data.project_id;
      if (!projectId) return;

      // Debounce flush per project
      const existing = flushTimers.get(projectId);
      if (existing) clearTimeout(existing);

      flushTimers.set(
        projectId,
        setTimeout(async () => {
          flushTimers.delete(projectId);
          try {
            const res = await fetch(
              `${DOC_UPDATER_URL}/project/${projectId}/flush`,
              { method: "POST" }
            );
            if (!res.ok && res.status !== 404) {
              console.warn(`[applied-ops] Flush failed for ${projectId}: ${res.status}`);
            }
          } catch {
            // doc-updater may not be ready
          }
        }, FLUSH_DEBOUNCE_MS)
      );
    } catch {
      // ignore parse errors
    }
  });

  return {
    close() {
      for (const timer of flushTimers.values()) clearTimeout(timer);
      flushTimers.clear();
      redis.disconnect();
    },
  };
}

main().catch((err) => {
  console.error("[bridge] Fatal error:", err);
  process.exit(1);
});
