/**
 * Watches the disk for file changes and pushes updates back to Overleaf.
 *
 * Uses chokidar to watch the sync directory. On file change/add, pushes the
 * update via Overleaf's doc-updater (OT pipeline) for live editor refresh.
 * New files are created via the TPDS private API.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { Db } from "mongodb";
import { findEntryByPath, type FolderEntry } from "./path-resolver.js";
import { fetchDocContent } from "./file-exporter.js";

const DOC_UPDATER_URL = process.env.DOC_UPDATER_URL || "http://127.0.0.1:3003";
const WEB_API_URL = process.env.WEB_API_URL || "http://sharelatex:4000";
const WEB_API_USER = process.env.WEB_API_USER || "sharelatex";
const WEB_API_PASSWORD = process.env.WEB_API_PASSWORD || "";

function basicAuthHeader(): string {
  const encoded = Buffer.from(`${WEB_API_USER}:${WEB_API_PASSWORD}`).toString(
    "base64"
  );
  return `Basic ${encoded}`;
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

/**
 * Create a new file in Overleaf via the TPDS (Third-Party Data Store) API.
 *
 * The TPDS endpoint accepts basic auth and handles both file creation and
 * updates. It creates parent folders as needed via EditorController.mkdirp()
 * and broadcasts real-time events to connected editors.
 *
 * @param projectId - The Overleaf project ID
 * @param relativePath - The file path relative to the project root
 * @param filePath - The absolute disk path of the file
 */
async function createFileInOverleaf(
  projectId: string,
  relativePath: string,
  filePath: string
): Promise<void> {
  const fileContent = await fs.promises.readFile(filePath);
  const encodedPath = relativePath
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  const url = `${WEB_API_URL}/project/${projectId}/contents/${encodedPath}`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(),
      "Content-Type": "application/octet-stream",
    },
    body: fileContent,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Failed to create file ${relativePath} in Overleaf: ${res.status} ${res.statusText} ${body}`
    );
  }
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

      await createFileInOverleaf(projectId, relativePath, filePath);
      console.log(`[import] Created file: ${projectName}/${relativePath}`);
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
