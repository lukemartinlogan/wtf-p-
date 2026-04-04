/**
 * Watches the disk for file changes and pushes updates back to Overleaf.
 *
 * Uses chokidar to watch the sync directory. On file change/add, pushes the
 * update via Overleaf's doc-updater (OT pipeline) for live editor refresh.
 * New files are created via Overleaf's TPDS (Third Party Data Store) API,
 * which handles docstore, MongoDB, folder creation, and editor notifications.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { Db, ObjectId } from "mongodb";
import FormData from "form-data";
import { findEntryByPath, type FolderEntry } from "./path-resolver.js";
import { fetchDocContent } from "./file-exporter.js";

const DOC_UPDATER_URL = process.env.DOC_UPDATER_URL || "http://127.0.0.1:3003";
const WEB_API_URL = process.env.WEB_API_URL || "http://127.0.0.1:3000";
const FILESTORE_URL = process.env.FILESTORE_URL || "http://127.0.0.1:3009";
const WEB_API_USER = process.env.WEB_API_USER || "sharelatex";
const WEB_API_PASSWORD = process.env.WEB_API_PASSWORD || "";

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
 * @returns Project directory and relative path, or null if outside sync dir
 */
function resolveFilePath(
  syncDir: string,
  filePath: string
): { projectDir: string; relativePath: string } | null {
  const rel = path.relative(syncDir, filePath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;

  const parts = rel.split(path.sep);
  if (parts.length < 2) return null;

  return {
    projectDir: parts[0],
    relativePath: parts.slice(1).join("/"),
  };
}

/**
 * Read the .overleaf-id file from a project directory to get the project ID.
 *
 * @param syncDir - The root sync directory
 * @param projectDir - The project directory name
 * @returns The project ID string, or null if file doesn't exist
 */
async function readProjectId(
  syncDir: string,
  projectDir: string
): Promise<string | null> {
  const idFilePath = path.join(syncDir, projectDir, ".overleaf-id");

  try {
    const projectId = await fs.promises.readFile(idFilePath, "utf-8");
    return projectId.trim();
  } catch {
    return null;
  }
}

/**
 * Look up an Overleaf project by directory. Tries .overleaf-id first,
 * falls back to name matching for backwards compatibility.
 *
 * @param db - MongoDB database
 * @param syncDir - The root sync directory
 * @param projectDir - The project directory name
 * @returns The project document from MongoDB, or null if not found
 */
async function findProject(
  db: Db,
  syncDir: string,
  projectDir: string
): Promise<any | null> {
  // First, try to read .overleaf-id file
  const projectId = await readProjectId(syncDir, projectDir);

  if (projectId) {
    try {
      const { ObjectId } = await import("mongodb");
      const project = await db.collection("projects").findOne({
        _id: new ObjectId(projectId),
      });

      if (project) {
        return project;
      }

      console.warn(
        `[import] .overleaf-id file exists for "${projectDir}" but project ${projectId} not found in database`
      );
    } catch (err) {
      console.error(
        `[import] Error looking up project by ID from .overleaf-id:`,
        err
      );
    }
  }

  // Fallback: look up by directory name (for backwards compatibility)
  const project = await db.collection("projects").findOne({
    name: projectDir,
  });

  if (!project) {
    console.warn(
      `[import] No project found for directory "${projectDir}" (neither .overleaf-id nor name match)`
    );
  }

  return project;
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

/**
 * Create or update a file in Overleaf via the TPDS (Third Party Data Store) API.
 *
 * Uses POST /project/:project_id/contents/:path which goes through Overleaf's
 * full EditorController.upsertDocWithPath code path. This handles:
 * - Creating parent folders automatically (mkdirp)
 * - Adding the doc to docstore + MongoDB
 * - Emitting reciveNewDoc via EditorRealTimeController → Redis → Socket.io
 *
 * Connected editors see the new file instantly without page reload.
 */
async function upsertFileViaTPDS(
  projectId: string,
  relativePath: string,
  filePath: string
): Promise<void> {
  const content = await fs.promises.readFile(filePath);
  const encodedPath = relativePath.split("/").map(encodeURIComponent).join("/");
  const auth = Buffer.from(`${WEB_API_USER}:${WEB_API_PASSWORD}`).toString("base64");
  const url = `${WEB_API_URL}/project/${projectId}/contents/${encodedPath}`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "X-Update-Source": "file-sync-bridge",
    },
    body: content,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `TPDS upsert failed for ${relativePath}: ${res.status} ${res.statusText} ${body}`
    );
  }
}

/**
 * Upload a binary file via TPDS with proper Content-Type.
 *
 * The key is setting application/octet-stream so TPDS treats it as binary.
 */
async function uploadBinaryFileViaFilestore(
  projectId: string,
  relativePath: string,
  filePath: string,
  db: Db
): Promise<void> {
  const content = await fs.promises.readFile(filePath);
  const encodedPath = relativePath.split("/").map(encodeURIComponent).join("/");
  const auth = Buffer.from(`${WEB_API_USER}:${WEB_API_PASSWORD}`).toString("base64");
  const url = `${WEB_API_URL}/project/${projectId}/contents/${encodedPath}`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "X-Update-Source": "file-sync-bridge",
      "Content-Type": "application/octet-stream",  // Binary content type
    },
    body: content,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Binary file upload failed for ${relativePath}: ${res.status} ${res.statusText} ${body}`
    );
  }
}

/**
 * Detect if a file is binary based on extension.
 */
function isBinaryFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  const binaryExts = ['.png', '.jpg', '.jpeg', '.gif', '.pdf', '.svg', '.eps', '.bmp', '.tiff'];
  return binaryExts.includes(ext);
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
    usePolling: true,  // Required for Docker volumes - inotify events don't work
    interval: 1000,    // Poll every 1 second
    // Ignore hidden files and common non-essential patterns
    ignored: [
      /(^|[/\\])\../, // dotfiles (covers .git)
      /node_modules/,
      /\.aux$/,
      /\.log$/,
      /\.synctex\.gz$/,
      /\.fls$/,
      /\.fdb_latexmk$/,
      /\.overleaf-id$/, // Overleaf project ID metadata (don't trigger on .overleaf-id changes)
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

    const { projectDir, relativePath } = resolved;

    try {
      // Look up the project using .overleaf-id or fallback to name
      const project = await findProject(db, syncDir, projectDir);
      if (!project) return;

      const projectId = project._id.toString();
      const projectName = project.name;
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
        // Binary file (PNG, PDF, SVG, etc.) - re-upload via filestore
        await uploadBinaryFileViaFilestore(projectId, relativePath, filePath, db);
        console.log(`[import] Updated binary file: ${projectName}/${relativePath}`);
      }
    } catch (err) {
      console.error(
        `[import] Error processing ${projectDir}/${relativePath}:`,
        err
      );
    }
  }

  async function handleAdd(filePath: string): Promise<void> {
    // Skip files being written by the exporter
    if (exportingPaths.has(filePath)) return;

    const resolved = resolveFilePath(syncDir, filePath);
    if (!resolved) return;

    const { projectDir, relativePath } = resolved;

    try {
      // Look up the project using .overleaf-id or fallback to name
      const project = await findProject(db, syncDir, projectDir);
      if (!project) return;

      const projectId = project._id.toString();
      const projectName = project.name;
      const rootFolder = project.rootFolder as FolderEntry[];

      // Skip if file already exists in Overleaf (initial sync can trigger add events)
      const existing = findEntryByPath(rootFolder, relativePath);
      if (existing) return;

      // Use filestore for binary files, TPDS for text files
      if (isBinaryFile(filePath)) {
        await uploadBinaryFileViaFilestore(projectId, relativePath, filePath, db);
        console.log(`[import] Created binary file: ${projectName}/${relativePath}`);
      } else {
        await upsertFileViaTPDS(projectId, relativePath, filePath);
        console.log(`[import] Created text file: ${projectName}/${relativePath}`);
      }
    } catch (err) {
      console.error(
        `[import] Error creating ${projectDir}/${relativePath}:`,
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

  watcher.on("ready", () => {
    console.log("[import] Chokidar watcher ready");
  });

  watcher.on("change", (filePath: string) => {
    console.log(`[import] File changed: ${filePath}`);
    debouncedHandler(filePath, handleChange);
  });

  watcher.on("add", (filePath: string) => {
    console.log(`[import] File added: ${filePath}`);
    debouncedHandler(filePath, handleAdd);
  });

  watcher.on("error", (err) => {
    console.error("[import] Watcher error:", err);
  });

  watcher.on("raw", (event, path, details) => {
    console.log(`[import] Raw event: ${event} ${path}`);
  });

  console.log(`[import] Watching ${syncDir} for file changes`);
  return watcher;
}
