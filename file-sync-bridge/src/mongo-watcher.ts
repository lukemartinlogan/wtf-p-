/**
 * Watches MongoDB change streams on the `projects` and `docs` collections.
 *
 * When a project structure changes (files added/renamed/deleted), triggers a
 * re-export. When a doc's content changes, writes just that doc to disk.
 *
 * Both change streams auto-resume on error with exponential backoff.
 */

import type { ChangeStream, Db, Document, ObjectId } from "mongodb";
import {
  resolveProjectTree,
  findEntryByDocId,
  type FolderEntry,
} from "./path-resolver.js";
import { exportProjectToDisk, fetchDocContent, writeDocToDisk } from "./file-exporter.js";
import { markExporting, unmarkExporting } from "./file-importer.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { execSync } from "node:child_process";

/** Tracks active sync operations to prevent re-entrance */
const activeSyncs = new Set<string>();

/** Tracks last export timestamp per project to prevent rapid re-exports */
const lastExportTime = new Map<string, number>();
const MIN_EXPORT_INTERVAL_MS = 5000;

/**
 * Perform a full export of a single project from MongoDB to disk.
 */
export async function syncProject(
  db: Db,
  projectId: string,
  syncDir: string
): Promise<void> {
  if (activeSyncs.has(projectId)) {
    console.log(`[sync] Skipping ${projectId} — sync already in progress`);
    return;
  }

  activeSyncs.add(projectId);

  try {
    const project = await db.collection("projects").findOne({
      _id: { $oid: projectId } as unknown as ObjectId,
    });

    if (!project) {
      // Try with ObjectId directly (change stream gives actual ObjectId)
      const { ObjectId: ObjId } = await import("mongodb");
      const proj = await db
        .collection("projects")
        .findOne({ _id: new ObjId(projectId) });
      if (!proj) {
        console.warn(`[sync] Project ${projectId} not found`);
        return;
      }
      await doExport(proj, syncDir);
    } else {
      await doExport(project, syncDir);
    }
  } finally {
    activeSyncs.delete(projectId);
  }
}

async function doExport(project: Document, syncDir: string): Promise<void> {
  const projectId = project._id.toString();
  const projectName = sanitizeProjectName(project.name as string);
  const basePath = path.join(syncDir, projectName);
  const rootFolder = project.rootFolder as FolderEntry[];
  const { docs, files } = resolveProjectTree(rootFolder);

  // Throttle: skip if we just exported this project recently
  const now = Date.now();
  const lastTime = lastExportTime.get(projectId);
  if (lastTime && now - lastTime < MIN_EXPORT_INTERVAL_MS) {
    return;
  }
  lastExportTime.set(projectId, now);

  console.log(
    `[sync] Exporting project "${project.name}" (${projectId}): ${docs.length} docs, ${files.length} files`
  );

  // Ensure project directory exists before git init / .overleaf-id
  await fs.promises.mkdir(basePath, { recursive: true });

  // Write .overleaf-id so the UI can map Overleaf project URLs to disk paths
  const overleafIdPath = path.join(basePath, ".overleaf-id");
  await fs.promises.writeFile(overleafIdPath, projectId, "utf-8");

  // Initialize a git repo if one doesn't exist yet
  const gitDir = path.join(basePath, ".git");
  if (!fs.existsSync(gitDir)) {
    try {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Overleaf",
        GIT_AUTHOR_EMAIL: "overleaf@localhost",
        GIT_COMMITTER_NAME: "Overleaf",
        GIT_COMMITTER_EMAIL: "overleaf@localhost",
      };
      const execOpts = { cwd: basePath, stdio: "pipe" as const, env: gitEnv };

      execSync("git init", execOpts);

      // Write .gitignore with LaTeX build artifacts and Overleaf metadata
      const gitignore = [
        "# LaTeX build artifacts",
        "*.aux",
        "*.log",
        "*.out",
        "*.toc",
        "*.lof",
        "*.lot",
        "*.bbl",
        "*.blg",
        "*.fls",
        "*.fdb_latexmk",
        "*.synctex.gz",
        "*.synctex(busy)",
        "*.nav",
        "*.snm",
        "*.vrb",
        "",
        "# Overleaf metadata",
        ".overleaf-id",
        "",
      ].join("\n");
      await fs.promises.writeFile(
        path.join(basePath, ".gitignore"),
        gitignore,
        "utf-8"
      );

      console.log(`[sync] Initialized git repo for "${project.name}"`);
    } catch (err) {
      console.warn(`[sync] Failed to initialize git repo for "${project.name}":`, err);
    }
  }

  // Mark all paths as exporting so the file watcher ignores them
  const allPaths = [
    ...docs.map((d) => path.join(basePath, d.path)),
    ...files.map((f) => path.join(basePath, f.path)),
  ];
  allPaths.forEach(markExporting);

  try {
    await exportProjectToDisk(projectId, basePath, docs, files);

    // Create initial commit if this is a fresh repo (no commits yet)
    try {
      execSync("git rev-parse HEAD", { cwd: basePath, stdio: "pipe" });
    } catch {
      // No commits yet — create the initial one
      try {
        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: "Overleaf",
          GIT_AUTHOR_EMAIL: "overleaf@localhost",
          GIT_COMMITTER_NAME: "Overleaf",
          GIT_COMMITTER_EMAIL: "overleaf@localhost",
        };
        const execOpts = { cwd: basePath, stdio: "pipe" as const, env: gitEnv };
        execSync("git add -A", execOpts);
        execSync('git commit -m "Initial import from Overleaf"', execOpts);
        console.log(`[sync] Created initial git commit for "${project.name}"`);
      } catch (err) {
        console.warn(`[sync] Failed to create initial commit for "${project.name}":`, err);
      }
    }
  } finally {
    // Unmark after a delay longer than chokidar's stabilityThreshold (300ms)
    // + debounce (500ms) + safety margin to prevent feedback loops
    setTimeout(() => {
      allPaths.forEach(unmarkExporting);
    }, 2000);
  }
}

/**
 * Sanitize a project name for use as a directory name.
 */
function sanitizeProjectName(name: string): string {
  return name.replace(/[/\\:*?"<>|]/g, "_").trim() || "unnamed-project";
}

/**
 * Perform initial sync of all projects to disk.
 */
export async function initialSync(db: Db, syncDir: string): Promise<void> {
  console.log("[sync] Starting initial sync of all projects...");

  const projects = await db
    .collection("projects")
    .find({}, { projection: { _id: 1, name: 1, rootFolder: 1 } })
    .toArray();

  console.log(`[sync] Found ${projects.length} projects`);

  for (const project of projects) {
    try {
      await doExport(project, syncDir);
    } catch (err) {
      console.error(
        `[sync] Error exporting project "${project.name}":`,
        err
      );
    }
  }

  console.log("[sync] Initial sync complete");
}

/**
 * Create a resilient change stream that auto-resumes on error.
 * Uses exponential backoff with a cap of 30 seconds.
 */
function createResilientStream(
  label: string,
  createFn: () => ChangeStream,
  onChangeFn: (change: Document) => void,
): { close: () => Promise<void> } {
  let stream: ChangeStream | null = null;
  let closed = false;
  let retryDelay = 1000;
  const MAX_RETRY_DELAY = 30000;

  function start(): void {
    if (closed) return;

    try {
      stream = createFn();
    } catch (err) {
      console.error(`[${label}] Failed to create change stream:`, err);
      scheduleRetry();
      return;
    }

    // Reset backoff on successful connection
    retryDelay = 1000;

    stream.on("change", (change: Document) => {
      onChangeFn(change);
    });

    stream.on("error", (err) => {
      console.error(`[${label}] Change stream error:`, err);
      scheduleRetry();
    });

    stream.on("close", () => {
      if (!closed) {
        console.warn(`[${label}] Change stream closed unexpectedly, resuming...`);
        scheduleRetry();
      }
    });
  }

  function scheduleRetry(): void {
    if (closed) return;
    console.log(`[${label}] Reconnecting in ${retryDelay}ms...`);
    setTimeout(() => {
      if (closed) return;
      // Close the old stream if it exists
      if (stream) {
        stream.removeAllListeners();
        stream.close().catch(() => {});
        stream = null;
      }
      retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
      start();
    }, retryDelay);
  }

  start();
  console.log(`[${label}] Listening for changes via MongoDB change stream`);

  return {
    async close(): Promise<void> {
      closed = true;
      if (stream) {
        stream.removeAllListeners();
        await stream.close().catch(() => {});
        stream = null;
      }
    },
  };
}

/**
 * Handle a change event on the `projects` collection.
 *
 * Only triggers a full re-export when the project structure (rootFolder)
 * changes — ignores metadata-only updates like lastOpened timestamps.
 */
function handleProjectChange(
  db: Db,
  syncDir: string,
  debounceTimers: Map<string, ReturnType<typeof setTimeout>>,
): (change: Document) => void {
  const DEBOUNCE_MS = 300;

  return (change: Document) => {
    const projectId = change.documentKey?._id?.toString();
    if (!projectId) return;

    // Only re-export if rootFolder was actually updated
    const updatedFields = change.updateDescription?.updatedFields;
    if (updatedFields) {
      const fieldNames = Object.keys(updatedFields);
      const structuralChange = fieldNames.some(
        (f) => f.startsWith("rootFolder") || f === "name"
      );
      if (!structuralChange) return;
    }

    const existing = debounceTimers.get(projectId);
    if (existing) clearTimeout(existing);

    debounceTimers.set(
      projectId,
      setTimeout(() => {
        debounceTimers.delete(projectId);

        if (change.fullDocument) {
          doExport(change.fullDocument, syncDir).catch((err) =>
            console.error(`[watch] Error re-exporting project ${projectId}:`, err)
          );
        } else {
          syncProject(db, projectId, syncDir).catch((err) =>
            console.error(`[watch] Error syncing project ${projectId}:`, err)
          );
        }
      }, DEBOUNCE_MS)
    );
  };
}

/**
 * Handle a change event on the `docs` collection.
 *
 * Writes the changed doc content to disk (single file, not full project).
 */
function handleDocChange(
  db: Db,
  syncDir: string,
  docsDebounce: Map<string, ReturnType<typeof setTimeout>>,
): (change: Document) => void {
  const DOCS_DEBOUNCE_MS = 300;

  return (change: Document) => {
    const docId = change.documentKey?._id?.toString();
    if (!docId) return;

    const existing = docsDebounce.get(docId);
    if (existing) clearTimeout(existing);

    docsDebounce.set(
      docId,
      setTimeout(async () => {
        docsDebounce.delete(docId);

        try {
          const fullDoc = change.fullDocument;
          if (!fullDoc?.project_id) return;

          const projectId = fullDoc.project_id.toString();
          const project = await db.collection("projects").findOne(
            { _id: fullDoc.project_id },
            { projection: { name: 1, rootFolder: 1 } }
          );
          if (!project) return;

          const rootFolder = project.rootFolder as FolderEntry[];
          const entry = findEntryByDocId(rootFolder, docId);
          if (!entry) return;

          const projectName = sanitizeProjectName(project.name as string);
          const basePath = path.join(syncDir, projectName);
          const filePath = path.join(basePath, entry.path);

          const content = await fetchDocContent(projectId, docId);
          markExporting(filePath);
          try {
            const written = await writeDocToDisk(basePath, entry, content);
            if (written) {
              console.log(`[watch:doc] Updated ${projectName}/${entry.path}`);
            }
          } finally {
            setTimeout(() => unmarkExporting(filePath), 1000);
          }
        } catch (err) {
          console.error(`[watch:doc] Error syncing doc ${docId}:`, err);
        }
      }, DOCS_DEBOUNCE_MS)
    );
  };
}

/**
 * Start watching MongoDB change streams for project and doc updates.
 * Both streams auto-resume on error with exponential backoff.
 *
 * @returns A handle with a close() method to shut down both streams.
 */
export function startChangeStreams(
  db: Db,
  syncDir: string
): { close: () => Promise<void> } {
  const projectDebounce = new Map<string, ReturnType<typeof setTimeout>>();
  const docsDebounce = new Map<string, ReturnType<typeof setTimeout>>();

  const projectStream = createResilientStream(
    "watch",
    () =>
      db.collection("projects").watch(
        [{ $match: { operationType: { $in: ["insert", "update", "replace"] } } }],
        { fullDocument: "updateLookup" }
      ),
    handleProjectChange(db, syncDir, projectDebounce),
  );

  const docsStream = createResilientStream(
    "watch:doc",
    () =>
      db.collection("docs").watch(
        [{ $match: { operationType: { $in: ["update", "replace"] } } }],
        { fullDocument: "updateLookup" }
      ),
    handleDocChange(db, syncDir, docsDebounce),
  );

  return {
    async close(): Promise<void> {
      await projectStream.close();
      await docsStream.close();
    },
  };
}

// Keep backward-compat export name for index.ts (will update index.ts too)
export const startChangeStream = startChangeStreams;
