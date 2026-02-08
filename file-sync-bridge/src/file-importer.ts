/**
 * Watches the disk for file changes and pushes updates back to Overleaf.
 *
 * Uses chokidar to watch the sync directory. On file change, pushes the
 * update via Overleaf's internal web API on port 4000.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { Db, ObjectId } from "mongodb";
import { findEntryByPath, type FolderEntry } from "./path-resolver.js";
import { fetchDocContent } from "./file-exporter.js";

const DOCSTORE_URL = process.env.DOCSTORE_URL || "http://sharelatex:3016";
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

interface ProjectMapping {
  projectId: string;
  projectName: string;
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
 * Push a document update to Overleaf via the docstore API (port 3016).
 *
 * Fetches the current doc version first, then POSTs the updated content
 * with an incremented version number. This bypasses the web API (which
 * requires session auth) and talks directly to the internal docstore
 * service using basic auth.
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
  // First, get current doc to obtain version and ranges
  const getUrl = `${DOCSTORE_URL}/project/${projectId}/doc/${docId}`;
  const getRes = await fetch(getUrl, {
    headers: { Authorization: basicAuthHeader() },
  });

  if (!getRes.ok) {
    throw new Error(
      `Failed to get doc ${docId} for version: ${getRes.status} ${getRes.statusText}`
    );
  }

  const currentDoc = await getRes.json() as {
    version?: number;
    ranges?: Record<string, unknown>;
  };
  const newVersion = (currentDoc.version || 0) + 1;
  const lines = content.split("\n");

  // Update doc via docstore
  const res = await fetch(getUrl, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      lines,
      version: newVersion,
      ranges: currentDoc.ranges || {},
    }),
  });

  if (!res.ok) {
    throw new Error(
      `Failed to push doc update for ${docId}: ${res.status} ${res.statusText}`
    );
  }

  // Flush document-updater then evict its Redis cache so Overleaf
  // picks up the new content on next load without a server restart.
  try {
    await fetch(`${DOC_UPDATER_URL}/project/${projectId}/flush`, {
      method: "POST",
      headers: { Authorization: basicAuthHeader() },
    });
    await fetch(`${DOC_UPDATER_URL}/project/${projectId}`, {
      method: "DELETE",
      headers: { Authorization: basicAuthHeader() },
    });
  } catch (err) {
    // Non-fatal — doc is saved in docstore, just won't show until manual reload
    console.warn(`[import] Failed to flush document-updater cache:`, err);
  }
}

/**
 * Upload a binary file to Overleaf via the web API.
 *
 * @param projectId - The Overleaf project ID
 * @param fileId - The file reference ID
 * @param filePath - The absolute disk path of the file
 */
async function pushFileUpdate(
  projectId: string,
  parentFolderId: string,
  fileName: string,
  filePath: string
): Promise<void> {
  const fileContent = await fs.promises.readFile(filePath);
  const blob = new Blob([fileContent]);

  const formData = new FormData();
  formData.append("qqfile", blob, fileName);

  const url = `${WEB_API_URL}/project/${projectId}/upload?folder_id=${parentFolderId}`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(),
    },
    body: formData,
  });

  if (!res.ok) {
    throw new Error(
      `Failed to upload file ${fileName}: ${res.status} ${res.statusText}`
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
        console.warn(
          `[import] No matching entry in project "${projectName}" for path: ${relativePath}`
        );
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
        // For file refs, we need the parent folder ID for upload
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

  watcher.on("change", (filePath: string) => {
    // Clear existing debounce timer
    const existing = debounceTimers.get(filePath);
    if (existing) clearTimeout(existing);

    // Set new debounce timer
    debounceTimers.set(
      filePath,
      setTimeout(() => {
        debounceTimers.delete(filePath);
        handleChange(filePath).catch((err) =>
          console.error(`[import] Unhandled error for ${filePath}:`, err)
        );
      }, DEBOUNCE_MS)
    );
  });

  watcher.on("error", (err) => {
    console.error("[import] Watcher error:", err);
  });

  console.log(`[import] Watching ${syncDir} for file changes`);
  return watcher;
}
