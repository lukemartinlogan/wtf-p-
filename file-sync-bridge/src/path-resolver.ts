/**
 * Reconstructs human-readable file paths from Overleaf's MongoDB project tree.
 *
 * Overleaf stores project files in a nested folder structure inside the
 * `projects` collection: `rootFolder[0].docs[]`, `rootFolder[0].folders[]`,
 * `rootFolder[0].fileRefs[]`. Each entry has `_id` and `name` fields.
 */

import type { ObjectId } from "mongodb";

export interface DocEntry {
  _id: ObjectId;
  name: string;
}

export interface FileRefEntry {
  _id: ObjectId;
  name: string;
  linkedFileData?: unknown;
  hash?: string;
  created?: Date;
}

export interface FolderEntry {
  _id: ObjectId;
  name: string;
  docs: DocEntry[];
  folders: FolderEntry[];
  fileRefs: FileRefEntry[];
}

export interface ResolvedDoc {
  id: string;
  path: string;
  name: string;
  type: "doc";
}

export interface ResolvedFile {
  id: string;
  path: string;
  name: string;
  type: "file";
}

export type ResolvedEntry = ResolvedDoc | ResolvedFile;

/**
 * Walk the Overleaf folder tree and produce flat path mappings.
 *
 * @param rootFolder - The root folder array from the MongoDB project document
 * @returns Arrays of resolved docs and file refs with their full paths
 */
export function resolveProjectTree(rootFolder: FolderEntry[]): {
  docs: ResolvedDoc[];
  files: ResolvedFile[];
} {
  const docs: ResolvedDoc[] = [];
  const files: ResolvedFile[] = [];

  function walk(folder: FolderEntry, prefix: string): void {
    for (const doc of folder.docs ?? []) {
      docs.push({
        id: doc._id.toString(),
        path: prefix + doc.name,
        name: doc.name,
        type: "doc",
      });
    }

    for (const fileRef of folder.fileRefs ?? []) {
      files.push({
        id: fileRef._id.toString(),
        path: prefix + fileRef.name,
        name: fileRef.name,
        type: "file",
      });
    }

    for (const subfolder of folder.folders ?? []) {
      walk(subfolder, prefix + subfolder.name + "/");
    }
  }

  if (rootFolder && rootFolder.length > 0) {
    walk(rootFolder[0], "");
  }

  return { docs, files };
}

/**
 * Find a doc or fileRef entry by its disk-relative path within the project tree.
 */
export function findEntryByPath(
  rootFolder: FolderEntry[],
  targetPath: string
): ResolvedEntry | null {
  const { docs, files } = resolveProjectTree(rootFolder);

  for (const doc of docs) {
    if (doc.path === targetPath) return doc;
  }
  for (const file of files) {
    if (file.path === targetPath) return file;
  }

  return null;
}

/**
 * Find a doc entry by its document ID within the project tree.
 */
export function findEntryByDocId(
  rootFolder: FolderEntry[],
  docId: string
): ResolvedDoc | null {
  const { docs } = resolveProjectTree(rootFolder);
  return docs.find((d) => d.id === docId) ?? null;
}
