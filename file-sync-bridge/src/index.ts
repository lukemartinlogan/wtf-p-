/**
 * File Sync Bridge — bidirectional sync between Overleaf MongoDB and disk.
 *
 * Orchestrates:
 * 1. Initial full sync of all projects on startup
 * 2. MongoDB change stream watcher for Overleaf → disk updates
 * 3. Chokidar file watcher for disk → Overleaf updates
 */

import { MongoClient, type Db } from "mongodb";
import { initialSync, startChangeStreams } from "./mongo-watcher.js";
import { startFileWatcher } from "./file-importer.js";

const MONGO_URL =
  process.env.MONGO_URL || "mongodb://mongo/sharelatex";
const SYNC_DIR = process.env.SYNC_DIR || "/overleaf-projects";
const DOC_UPDATER_URL = process.env.DOC_UPDATER_URL || "http://localhost:3003";
const FLUSH_INTERVAL_MS = parseInt(process.env.FLUSH_INTERVAL_MS || "10000", 10);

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

  // 4. Start periodic doc-updater flush (forces Overleaf to write in-memory
  //    edits to MongoDB, which triggers our change stream → disk export).
  //    Without this, edits only reach MongoDB after ~5 min idle timeout.
  const flushTimer = startPeriodicFlush(db);

  console.log("[bridge] File Sync Bridge running");

  // Graceful shutdown
  async function shutdown(signal: string): Promise<void> {
    console.log(`[bridge] Received ${signal}, shutting down...`);

    clearInterval(flushTimer);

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
 * Periodically flush all projects via doc-updater API.
 *
 * Overleaf's doc-updater keeps live edits in Redis and only writes them
 * to MongoDB after ~5 minutes of idle time. This flush forces the write
 * so our MongoDB change stream fires promptly.
 */
function startPeriodicFlush(db: Db): NodeJS.Timeout {
  console.log(`[flush] Periodic doc-updater flush every ${FLUSH_INTERVAL_MS}ms`);

  return setInterval(async () => {
    try {
      const projects = await db
        .collection("projects")
        .find({}, { projection: { _id: 1 } })
        .toArray();

      for (const project of projects) {
        const projectId = project._id.toString();
        try {
          const res = await fetch(
            `${DOC_UPDATER_URL}/project/${projectId}/flush`,
            { method: "POST" }
          );
          if (!res.ok && res.status !== 404) {
            console.warn(`[flush] Failed to flush project ${projectId}: ${res.status}`);
          }
        } catch {
          // doc-updater may not be ready yet, ignore
        }
      }
    } catch (err) {
      console.warn("[flush] Error during periodic flush:", err);
    }
  }, FLUSH_INTERVAL_MS);
}

main().catch((err) => {
  console.error("[bridge] Fatal error:", err);
  process.exit(1);
});
