/**
 * Watches MongoDB change streams on the `projects` collection for updates.
 *
 * When a project is created or updated, triggers a re-export of the
 * affected project's files to disk.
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

/**
 * Perform a full export of a single project from MongoDB to disk.
 *
 * @param db - MongoDB database connection
 * @param projectId - The project ID to export
 * @param syncDir - Root sync directory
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
    // Unmark after a short delay to let filesystem events settle
    setTimeout(() => {
      allPaths.forEach(unmarkExporting);
    }, 1000);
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
 *
 * @param db - MongoDB database connection
 * @param syncDir - Root sync directory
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
 * Start watching MongoDB change streams for project updates.
 *
 * @param db - MongoDB database connection
 * @param syncDir - Root sync directory
 * @returns The change stream instance
 */
export function startChangeStream(
  db: Db,
  syncDir: string
): ChangeStream {
  // Watch for changes to projects (insert, update, replace)
  const pipeline = [
    {
      $match: {
        operationType: { $in: ["insert", "update", "replace"] },
      },
    },
  ];

  const changeStream = db.collection("projects").watch(pipeline, {
    fullDocument: "updateLookup",
  });

  // Debounce per project
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const DEBOUNCE_MS = 300;

  changeStream.on("change", (change: Document) => {
    const projectId = change.documentKey?._id?.toString();
    if (!projectId) return;

    // Clear existing debounce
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
  });

  changeStream.on("error", (err) => {
    console.error("[watch] Change stream error:", err);
  });

  console.log("[watch] Listening for project changes via MongoDB change stream");

  // Also watch the `docs` collection for content changes.
  // Document-updater flushes edited doc content here. This is how we detect
  // in-editor text edits (the `projects` collection only changes on structural edits).
  const docsPipeline = [
    {
      $match: {
        operationType: { $in: ["update", "replace"] },
      },
    },
  ];

  const docsChangeStream = db.collection("docs").watch(docsPipeline, {
    fullDocument: "updateLookup",
  });

  const docsDebounce = new Map<string, ReturnType<typeof setTimeout>>();
  const DOCS_DEBOUNCE_MS = 300;

  docsChangeStream.on("change", (change: Document) => {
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

          markExporting(filePath);
          try {
            const content = await fetchDocContent(projectId, docId);
            await writeDocToDisk(basePath, entry, content);
            console.log(`[watch:doc] Updated ${projectName}/${entry.path}`);
          } finally {
            setTimeout(() => unmarkExporting(filePath), 500);
          }
        } catch (err) {
          console.error(`[watch:doc] Error syncing doc ${docId}:`, err);
        }
      }, DOCS_DEBOUNCE_MS)
    );
  });

  docsChangeStream.on("error", (err) => {
    console.error("[watch:doc] Docs change stream error:", err);
  });

  console.log("[watch] Listening for doc content changes via MongoDB change stream");

  return changeStream;
}
