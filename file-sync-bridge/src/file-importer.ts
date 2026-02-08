/**
 * Watches the disk for file changes and pushes updates back to Overleaf.
 *
 * Uses chokidar to watch the sync directory. On file change/add, pushes the
 * update via Overleaf's doc-updater (OT pipeline) for live editor refresh.
 * New files are created via direct MongoDB + docstore insertion.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import { ObjectId, type Db } from "mongodb";
import { Redis } from "ioredis";
import { findEntryByPath, type FolderEntry } from "./path-resolver.js";
import { fetchDocContent } from "./file-exporter.js";

const DOC_UPDATER_URL = process.env.DOC_UPDATER_URL || "http://127.0.0.1:3003";
const DOCSTORE_URL = process.env.DOCSTORE_URL || "http://127.0.0.1:3016";
const REDIS_HOST = process.env.REDIS_HOST || "redis";
const REDIS_PORT = parseInt(process.env.REDIS_PORT || "6379", 10);

/** Lazy-initialized Redis client for publishing editor notifications */
let redisClient: Redis | null = null;

function getRedis(): Redis {
  if (!redisClient) {
    redisClient = new Redis({ host: REDIS_HOST, port: REDIS_PORT, lazyConnect: true });
    redisClient.on("error", (err: Error) => console.warn("[import] Redis error:", err.message));
  }
  return redisClient;
}

/**
 * Notify Overleaf editors that a new doc was added to the project.
 *
 * Publishes to the `editor-events` Redis channel using the same message
 * format as Overleaf's EditorRealTimeController.emitToRoom().
 * The real-time service subscribes to this channel and broadcasts to
 * all Socket.io clients in the project room.
 */
async function notifyEditorNewDoc(
  projectId: string,
  parentFolderId: string,
  docId: string,
  docName: string
): Promise<void> {
  try {
    const redis = getRedis();
    // Publish to the global editor-events channel (Overleaf default when
    // PUBLISH_ON_INDIVIDUAL_CHANNELS is not set). The real-time service
    // routes messages to the correct project room via room_id.
    const channel = "editor-events";
    const message = JSON.stringify({
      room_id: projectId,
      message: "reciveNewDoc",
      payload: [
        parentFolderId,
        { _id: docId, name: docName },
        { _id: "file-sync-bridge" },
        null,
      ],
    });
    await redis.publish(channel, message);
    console.log(`[import] Notified editor of new doc: ${docName} in project ${projectId}`);
  } catch (err) {
    console.warn("[import] Failed to notify editor of new doc:", err);
  }
}

/** Tracks which files the exporter is currently writing — skip these in the watcher */
const exportingPaths = new Set<string>();

/** Mark a path as being exported (written by the exporter, not user) */
export function markExporting(filePath: string): void {
  exportingPaths.add(filePath);
}

/** Unmark a path after export write completes */
export function unmarkExporting(filePath: string): void {
  exportingPaths.delete(filePath);
}

/**
 * Resolve a disk path to its Overleaf project and relative file path.
 *
 * @param syncDir - The root sync directory (e.g. /overleaf-projects)
 * @param filePath - The absolute path of the changed file
 * @returns Project name and relative path, or null if outside sync dir
 */
function resolveFilePath(
  syncDir: string,
  filePath: string
): { projectName: string; relativePath: string } | null {
  const rel = path.relative(syncDir, filePath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;

  const parts = rel.split(path.sep);
  if (parts.length < 2) return null;

  return {
    projectName: parts[0],
    relativePath: parts.slice(1).join("/"),
  };
}

/**
 * Push a document update via doc-updater's setDoc endpoint (port 3003).
 *
 * This goes through Overleaf's full OT pipeline: doc-updater diffs the old
 * and new content, generates ShareJS ops, publishes them to the
 * `applied-ops` Redis channel, and the real-time service broadcasts them
 * to all connected editors. Changes appear live without page reload.
 *
 * @param projectId - The Overleaf project ID
 * @param docId - The document ID
 * @param content - The new text content
 */
async function pushDocUpdate(
  projectId: string,
  docId: string,
  content: string
): Promise<void> {
  const lines = content.split("\n");
  const url = `${DOC_UPDATER_URL}/project/${projectId}/doc/${docId}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      lines,
      source: "file-sync-bridge",
      user_id: "anonymous-file-sync",
      undoing: false,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to push doc update via doc-updater for ${docId}: ${res.status} ${res.statusText} ${body}`
    );
  }
}

/** Text file extensions that should be created as docs in Overleaf's docstore */
const TEXT_EXTENSIONS = new Set([
  ".tex", ".bib", ".bbl", ".cls", ".sty", ".txt", ".md", ".csv",
  ".tikz", ".pgf", ".bst", ".ist", ".def", ".cfg", ".ltx", ".dtx",
  ".ins", ".lco", ".bbx", ".cbx", ".dbx",
]);

/**
 * Find or create the parent folder for a nested path in the MongoDB project tree.
 *
 * For a path like "chapters/intro.tex", ensures the "chapters" folder exists
 * in rootFolder[0].folders and returns the MongoDB path to the folder's docs array.
 *
 * @returns The MongoDB array path for $push and the folder's ObjectId
 */
async function ensureParentFolder(
  db: Db,
  projectId: string,
  relativePath: string
): Promise<{ arrayPath: string; folderId: ObjectId }> {
  const parts = relativePath.split("/");
  if (parts.length === 1) {
    // File is in root folder
    const project = await db.collection("projects").findOne(
      { _id: new ObjectId(projectId) },
      { projection: { "rootFolder.0._id": 1 } }
    );
    return {
      arrayPath: "rootFolder.0.docs",
      folderId: project!.rootFolder[0]._id,
    };
  }

  // Navigate/create folder hierarchy
  let currentPath = "rootFolder.0";
  let currentFolderId: ObjectId | null = null;

  // Get fresh project state
  const project = await db.collection("projects").findOne(
    { _id: new ObjectId(projectId) }
  );
  if (!project) throw new Error(`Project ${projectId} not found`);

  let currentFolder = project.rootFolder[0] as FolderEntry;

  // Walk each folder segment (all but the last part which is the filename)
  for (let i = 0; i < parts.length - 1; i++) {
    const folderName = parts[i];
    const existingIdx = (currentFolder.folders ?? []).findIndex(
      (f: FolderEntry) => f.name === folderName
    );

    if (existingIdx >= 0) {
      currentPath = `${currentPath}.folders.${existingIdx}`;
      currentFolder = currentFolder.folders[existingIdx];
      currentFolderId = currentFolder._id as unknown as ObjectId;
    } else {
      // Create the folder
      const newFolderId = new ObjectId();
      const newFolder = {
        _id: newFolderId,
        name: folderName,
        docs: [],
        folders: [],
        fileRefs: [],
      };
      await db.collection("projects").updateOne(
        { _id: new ObjectId(projectId) },
        { $push: { [`${currentPath}.folders`]: newFolder } as any }
      );
      // Update path for next iteration
      const newIdx = (currentFolder.folders ?? []).length;
      currentPath = `${currentPath}.folders.${newIdx}`;
      currentFolder = newFolder as unknown as FolderEntry;
      currentFolderId = newFolderId;
    }
  }

  return {
    arrayPath: `${currentPath}.docs`,
    folderId: currentFolderId ?? project.rootFolder[0]._id,
  };
}

/**
 * Create a new text document in Overleaf via direct MongoDB + docstore.
 *
 * 1. Generates a new ObjectId for the document
 * 2. Creates the doc content in docstore (port 3016) with initial lines
 * 3. Registers the doc in the MongoDB project's folder tree
 *
 * Connected editors will see the new file after refreshing the file tree.
 *
 * @param db - MongoDB database connection
 * @param projectId - The Overleaf project ID
 * @param relativePath - The file path relative to the project root
 * @param filePath - The absolute disk path of the file
 */
async function createDocInOverleaf(
  db: Db,
  projectId: string,
  relativePath: string,
  filePath: string
): Promise<void> {
  const content = await fs.promises.readFile(filePath, "utf-8");
  const lines = content.split("\n");
  const docId = new ObjectId();
  const fileName = path.basename(relativePath);

  // 1. Create doc content in docstore
  const docstoreUrl = `${DOCSTORE_URL}/project/${projectId}/doc/${docId.toString()}`;
  const res = await fetch(docstoreUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ lines, version: 0, ranges: {} }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to create doc in docstore for ${relativePath}: ${res.status} ${res.statusText} ${body}`
    );
  }

  // 2. Find/create parent folder and register doc in MongoDB
  const { arrayPath, folderId } = await ensureParentFolder(db, projectId, relativePath);
  await db.collection("projects").updateOne(
    { _id: new ObjectId(projectId) },
    { $push: { [arrayPath]: { _id: docId, name: fileName } } as any }
  );

  // 3. Notify connected Overleaf editors so the file tree updates without reload
  const folderIdStr = folderId ? String(folderId) : projectId;
  await notifyEditorNewDoc(projectId, folderIdStr, docId.toString(), fileName);
}

/**
 * Start watching a sync directory for file changes and push them to Overleaf.
 *
 * @param syncDir - The root sync directory
 * @param db - MongoDB database connection
 * @returns The chokidar watcher instance
 */
export function startFileWatcher(syncDir: string, db: Db): FSWatcher {
  // Debounce timers per file path
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const DEBOUNCE_MS = 500;

  const watcher = chokidar.watch(syncDir, {
    ignoreInitial: true,
    persistent: true,
    // Ignore hidden files and common non-essential patterns
    ignored: [
      /(^|[/\\])\../, // dotfiles (covers .git)
      /node_modules/,
      /\.aux$/,
      /\.log$/,
      /\.synctex\.gz$/,
      /\.fls$/,
      /\.fdb_latexmk$/,
      /\.overleaf-id$/, // Overleaf project ID metadata
    ],
    awaitWriteFinish: {
      stabilityThreshold: 300,
      pollInterval: 100,
    },
  });

  async function handleChange(filePath: string): Promise<void> {
    // Skip files being written by the exporter
    if (exportingPaths.has(filePath)) return;

    const resolved = resolveFilePath(syncDir, filePath);
    if (!resolved) return;

    const { projectName, relativePath } = resolved;

    try {
      // Look up the project by name
      const project = await db.collection("projects").findOne({
        name: projectName,
      });

      if (!project) {
        console.warn(
          `[import] No project found with name "${projectName}" for ${relativePath}`
        );
        return;
      }

      const projectId = project._id.toString();
      const rootFolder = project.rootFolder as FolderEntry[];
      const entry = findEntryByPath(rootFolder, relativePath);

      if (!entry) {
        // File doesn't exist in Overleaf yet — this is handled by handleAdd
        return;
      }

      if (entry.type === "doc") {
        const content = await fs.promises.readFile(filePath, "utf-8");

        // Compare with Overleaf's current content to avoid sync loops
        try {
          const overleafContent = await fetchDocContent(projectId, entry.id);
          if (overleafContent === content) return;
        } catch {
          // If we can't fetch for comparison, proceed with the push
        }

        await pushDocUpdate(projectId, entry.id, content);
        console.log(`[import] Updated doc: ${projectName}/${relativePath}`);
      } else {
        console.log(
          `[import] Binary file change detected: ${projectName}/${relativePath} (skipping — use Overleaf UI for binary uploads)`
        );
      }
    } catch (err) {
      console.error(
        `[import] Error processing ${projectName}/${relativePath}:`,
        err
      );
    }
  }

  async function handleAdd(filePath: string): Promise<void> {
    // Skip files being written by the exporter
    if (exportingPaths.has(filePath)) return;

    const resolved = resolveFilePath(syncDir, filePath);
    if (!resolved) return;

    const { projectName, relativePath } = resolved;

    try {
      const project = await db.collection("projects").findOne({
        name: projectName,
      });

      if (!project) {
        console.warn(
          `[import] No project found with name "${projectName}" for new file ${relativePath}`
        );
        return;
      }

      const projectId = project._id.toString();
      const rootFolder = project.rootFolder as FolderEntry[];

      // Skip if file already exists in Overleaf (initial sync can trigger add events)
      const existing = findEntryByPath(rootFolder, relativePath);
      if (existing) return;

      const ext = path.extname(relativePath).toLowerCase();
      if (TEXT_EXTENSIONS.has(ext)) {
        await createDocInOverleaf(db, projectId, relativePath, filePath);
        console.log(`[import] Created doc: ${projectName}/${relativePath}`);
      } else {
        console.log(
          `[import] Binary file added: ${projectName}/${relativePath} (skipping — use Overleaf UI for binary uploads)`
        );
      }
    } catch (err) {
      console.error(
        `[import] Error creating ${projectName}/${relativePath}:`,
        err
      );
    }
  }

  function debouncedHandler(
    filePath: string,
    handler: (p: string) => Promise<void>
  ): void {
    const existing = debounceTimers.get(filePath);
    if (existing) clearTimeout(existing);

    debounceTimers.set(
      filePath,
      setTimeout(() => {
        debounceTimers.delete(filePath);
        handler(filePath).catch((err) =>
          console.error(`[import] Unhandled error for ${filePath}:`, err)
        );
      }, DEBOUNCE_MS)
    );
  }

  watcher.on("change", (filePath: string) => {
    debouncedHandler(filePath, handleChange);
  });

  watcher.on("add", (filePath: string) => {
    debouncedHandler(filePath, handleAdd);
  });

  watcher.on("error", (err) => {
    console.error("[import] Watcher error:", err);
  });

  console.log(`[import] Watching ${syncDir} for file changes`);
  return watcher;
}
