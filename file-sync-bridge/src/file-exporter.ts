/**
 * Exports files from Overleaf's internal services (docstore, filestore) to disk.
 *
 * - Text documents: fetched from docstore at port 3016
 * - Binary files (images, PDFs, etc.): fetched from filestore at port 3009
 * - Auth via Overleaf's internal httpAuthUsers (basic auth)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ResolvedDoc, ResolvedFile } from "./path-resolver.js";

const DOCSTORE_URL = process.env.DOCSTORE_URL || "http://sharelatex:3016";
const FILESTORE_URL = process.env.FILESTORE_URL || "http://sharelatex:3009";
const WEB_API_USER = process.env.WEB_API_USER || "sharelatex";
const WEB_API_PASSWORD = process.env.WEB_API_PASSWORD || "";

function basicAuthHeader(): string {
  const encoded = Buffer.from(`${WEB_API_USER}:${WEB_API_PASSWORD}`).toString(
    "base64"
  );
  return `Basic ${encoded}`;
}

/**
 * Fetch a text document's raw content from docstore.
 *
 * @param projectId - The Overleaf project ID
 * @param docId - The document ID
 * @returns The raw text content
 */
export async function fetchDocContent(
  projectId: string,
  docId: string
): Promise<string> {
  const url = `${DOCSTORE_URL}/project/${projectId}/doc/${docId}/raw`;
  const res = await fetch(url, {
    headers: { Authorization: basicAuthHeader() },
  });

  if (!res.ok) {
    throw new Error(
      `Failed to fetch doc ${docId} from project ${projectId}: ${res.status} ${res.statusText}`
    );
  }

  return res.text();
}

/**
 * Fetch a binary file from filestore.
 *
 * @param projectId - The Overleaf project ID
 * @param fileId - The file reference ID
 * @returns The file content as a Buffer
 */
export async function fetchFileContent(
  projectId: string,
  fileId: string
): Promise<Buffer> {
  const url = `${FILESTORE_URL}/project/${projectId}/file/${fileId}`;
  const res = await fetch(url, {
    headers: { Authorization: basicAuthHeader() },
  });

  if (!res.ok) {
    throw new Error(
      `Failed to fetch file ${fileId} from project ${projectId}: ${res.status} ${res.statusText}`
    );
  }

  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Write a text document to disk, creating parent directories as needed.
 * Skips the write if the file already has identical content (prevents sync loops).
 *
 * @returns true if file was written, false if skipped (content unchanged)
 */
export async function writeDocToDisk(
  basePath: string,
  doc: ResolvedDoc,
  content: string
): Promise<boolean> {
  const filePath = path.join(basePath, doc.path);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });

  // Compare with existing content to avoid triggering chokidar needlessly
  try {
    const existing = await fs.promises.readFile(filePath, "utf-8");
    if (existing === content) return false;
  } catch {
    // File doesn't exist yet — proceed with write
  }

  await fs.promises.writeFile(filePath, content, "utf-8");
  return true;
}

/**
 * Write a binary file to disk, creating parent directories as needed.
 *
 * @param basePath - The project directory on disk
 * @param file - The resolved file entry
 * @param content - The binary content
 */
export async function writeFileToDisk(
  basePath: string,
  file: ResolvedFile,
  content: Buffer
): Promise<void> {
  const filePath = path.join(basePath, file.path);
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, content);
}

/**
 * Export all docs and files for a project to disk.
 *
 * @param projectId - The Overleaf project ID
 * @param basePath - The project directory on disk
 * @param docs - Resolved document entries
 * @param files - Resolved file reference entries
 */
export async function exportProjectToDisk(
  projectId: string,
  basePath: string,
  docs: ResolvedDoc[],
  files: ResolvedFile[]
): Promise<void> {
  // Ensure project directory exists
  await fs.promises.mkdir(basePath, { recursive: true });

  // Export docs in parallel (bounded concurrency)
  const docPromises = docs.map(async (doc) => {
    try {
      const content = await fetchDocContent(projectId, doc.id);
      await writeDocToDisk(basePath, doc, content);
      console.log(`  [doc] ${doc.path}`);
    } catch (err) {
      console.error(`  [doc] FAILED ${doc.path}:`, err);
    }
  });

  // Export binary files in parallel
  const filePromises = files.map(async (file) => {
    try {
      const content = await fetchFileContent(projectId, file.id);
      await writeFileToDisk(basePath, file, content);
      console.log(`  [file] ${file.path}`);
    } catch (err) {
      console.error(`  [file] FAILED ${file.path}:`, err);
    }
  });

  await Promise.all([...docPromises, ...filePromises]);
}
