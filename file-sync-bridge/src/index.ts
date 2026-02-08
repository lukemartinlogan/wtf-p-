/**
 * File Sync Bridge — bidirectional sync between Overleaf MongoDB and disk.
 *
 * Orchestrates:
 * 1. Initial full sync of all projects on startup
 * 2. MongoDB change stream watcher for Overleaf → disk updates
 * 3. Chokidar file watcher for disk → Overleaf updates
 */

import { MongoClient } from "mongodb";
import { initialSync, startChangeStreams } from "./mongo-watcher.js";
import { startFileWatcher } from "./file-importer.js";

const MONGO_URL =
  process.env.MONGO_URL || "mongodb://mongo/sharelatex";
const SYNC_DIR = process.env.SYNC_DIR || "/overleaf-projects";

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

  console.log("[bridge] File Sync Bridge running");

  // Graceful shutdown
  async function shutdown(signal: string): Promise<void> {
    console.log(`[bridge] Received ${signal}, shutting down...`);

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

main().catch((err) => {
  console.error("[bridge] Fatal error:", err);
  process.exit(1);
});
