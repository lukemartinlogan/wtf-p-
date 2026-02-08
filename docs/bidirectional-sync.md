# Bidirectional File Sync

The file-sync-bridge service provides real-time bidirectional synchronization between Overleaf's MongoDB database and the shared disk volume. Changes made in the Overleaf editor appear on disk within ~300ms, and changes made on disk (e.g., by Claude Code) appear in Overleaf within ~500ms.

## Architecture

```
┌─────────────────┐       MongoDB         ┌───────────────────┐
│                 │    change streams      │                   │
│    Overleaf     │ ───────────────────>   │  file-sync-bridge │
│   (sharelatex)  │                        │                   │
│                 │  <──────────────────   │   chokidar watch  │
│   docstore API  │    HTTP push           │                   │
└─────────────────┘                        └───────────────────┘
        ^                                          |
        |             ┌──────────────┐             |
        └─────────────│    shared    │─────────────┘
                      │    volume    │
                      │  /overleaf-  │
                      │  projects/   │
                      └──────────────┘
                             ^
                             |
                      ┌──────────────┐
                      │ claude-code- │
                      │     ui       │
                      └──────────────┘
```

Three containers share the `overleaf-projects` volume:
- **file-sync-bridge** — reads from MongoDB, writes to disk; watches disk, pushes to Overleaf APIs
- **claude-code-ui** — Claude CLI reads/writes files on disk via terminal
- **sharelatex** — Overleaf stores content in MongoDB, served to the browser

## Overleaf to Disk (MongoDB Change Streams)

### How It Works

The bridge opens two MongoDB change streams on the `sharelatex` database:

1. **`projects` collection** — watches for structural changes (files added, renamed, deleted, project renamed)
2. **`docs` collection** — watches for document content updates

```typescript
// mongo-watcher.ts:417-435
db.collection("projects").watch(
    [{ $match: { operationType: { $in: ["insert", "update", "replace"] } } }],
    { fullDocument: "updateLookup" }
);

db.collection("docs").watch(
    [{ $match: { operationType: { $in: ["update", "replace"] } } }],
    { fullDocument: "updateLookup" }
);
```

MongoDB must run as a replica set for change streams to work. The `docker-compose.yml` starts mongo with `--replSet overleaf` and an init script configures the single-node replica set.

### Project Structure Changes

When a project's `rootFolder` or `name` field changes, the bridge performs a full re-export: fetches all docs from docstore (port 3016) and all binary files from filestore (port 3009), writing them to `/{syncDir}/{projectName}/`.

Non-structural updates (like `lastOpened` timestamps) are filtered out to avoid unnecessary re-exports:

```typescript
// mongo-watcher.ts:312-318
const fieldNames = Object.keys(updatedFields);
const structuralChange = fieldNames.some(
    (f) => f.startsWith("rootFolder") || f === "name"
);
if (!structuralChange) return;
```

### Document Content Changes

When a doc's content changes, only that single file is updated on disk. The bridge:
1. Looks up the doc's project to find its path within the folder tree
2. Fetches the raw content from docstore (`GET /project/{id}/doc/{docId}/raw`)
3. Compares with the existing file on disk — skips the write if content is identical
4. Writes the new content to the file

### Auto-Resume with Exponential Backoff

Change streams can die from network errors or MongoDB idle timeouts. The `createResilientStream()` wrapper automatically reconnects:

```typescript
// mongo-watcher.ts:222-292
function createResilientStream(label, createFn, onChangeFn) {
    let retryDelay = 1000;          // Start at 1 second
    const MAX_RETRY_DELAY = 30000;  // Cap at 30 seconds

    // On error or unexpected close:
    retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
    setTimeout(() => start(), retryDelay);

    // Reset backoff on successful connection:
    retryDelay = 1000;
}
```

### Export Throttling

Rapid successive changes to the same project are debounced (300ms) and throttled (minimum 5 seconds between full exports):

```typescript
// mongo-watcher.ts:76-81
const MIN_EXPORT_INTERVAL_MS = 5000;
const lastTime = lastExportTime.get(projectId);
if (lastTime && now - lastTime < MIN_EXPORT_INTERVAL_MS) return;
```

## Disk to Overleaf (Chokidar File Watcher)

### How It Works

The bridge uses chokidar to watch the sync directory for file changes:

```typescript
// file-importer.ts:190-208
chokidar.watch(syncDir, {
    ignoreInitial: true,
    ignored: [
        /(^|[/\\])\../,       // dotfiles (.git, .overleaf-id)
        /node_modules/,
        /\.aux$/, /\.log$/,   // LaTeX build artifacts
        /\.synctex\.gz$/,
        /\.fls$/, /\.fdb_latexmk$/,
        /\.overleaf-id$/,
    ],
    awaitWriteFinish: {
        stabilityThreshold: 300,  // Wait for file to stop changing
        pollInterval: 100,
    },
});
```

### Push Path for Text Documents

When a `.tex` (or other text doc) changes on disk:

1. **Resolve project** — map the file path back to an Overleaf project name and relative path
2. **Find the doc entry** — look up the doc ID in the project's `rootFolder` tree
3. **Content comparison** — fetch current content from docstore and compare. If identical, skip (prevents sync loops)
4. **Push to docstore** — POST the new content as a `lines` array with incremented version number
5. **Flush doc-updater** — POST to doc-updater (port 3003) to flush, then DELETE to evict its Redis cache, so the Overleaf editor picks up the change on next load

```typescript
// file-importer.ts:81-140
async function pushDocUpdate(projectId, docId, content) {
    // Get current version
    const currentDoc = await fetch(`${DOCSTORE_URL}/project/${projectId}/doc/${docId}`);
    const newVersion = (currentDoc.version || 0) + 1;

    // Update doc
    await fetch(url, {
        method: "POST",
        body: JSON.stringify({ lines: content.split("\n"), version: newVersion, ranges })
    });

    // Flush doc-updater cache
    await fetch(`${DOC_UPDATER_URL}/project/${projectId}/flush`, { method: "POST" });
    await fetch(`${DOC_UPDATER_URL}/project/${projectId}`, { method: "DELETE" });
}
```

### Binary Files

Binary file uploads are currently logged but not pushed back (the Overleaf upload API requires multipart form auth). The infrastructure exists (`pushFileUpdate`) but is skipped in practice. Binary files should be uploaded through the Overleaf UI.

## Sync Loop Prevention

Without safeguards, edits would bounce infinitely: disk change -> push to Overleaf -> change stream fires -> write back to disk -> chokidar fires -> push again...

Three mechanisms prevent this:

### 1. Export Path Marking

When the bridge writes a file to disk (Overleaf -> disk direction), it marks the path in a `Set` before writing and unmarks it after a delay. The chokidar handler checks this set and skips marked paths:

```typescript
// file-importer.ts:29-38
const exportingPaths = new Set<string>();
export function markExporting(filePath: string): void { exportingPaths.add(filePath); }
export function unmarkExporting(filePath: string): void { exportingPaths.delete(filePath); }

// file-importer.ts:212
if (exportingPaths.has(filePath)) return;  // Skip files being written by exporter
```

The unmark delay (1-2 seconds) is longer than chokidar's detection window (stabilityThreshold 300ms + debounce 500ms) to ensure the skip works reliably.

### 2. Content Comparison (Overleaf -> Disk)

Before writing a file to disk, the exporter compares the new content with what's already on disk. If identical, the write is skipped entirely:

```typescript
// file-exporter.ts:91-96
const existing = await fs.promises.readFile(filePath, "utf-8");
if (existing === content) return false;  // Content unchanged, skip write
```

### 3. Content Comparison (Disk -> Overleaf)

Before pushing a disk edit to Overleaf, the importer fetches the current docstore content and compares. If the content already matches, the push is skipped:

```typescript
// file-importer.ts:247-252
const overleafContent = await fetchDocContent(projectId, entry.id);
if (overleafContent === content) return;  // Already in sync, skip push
```

## Network Architecture

The file-sync-bridge runs in sharelatex's network namespace (`network_mode: "service:sharelatex"`) so it can reach Overleaf's internal services on `127.0.0.1`:

| Service | Port | Purpose |
|---------|------|---------|
| docstore | 3016 | Read/write text document content |
| filestore | 3009 | Read binary file content |
| doc-updater | 3003 | Flush/invalidate document editor cache |
| web API | 4000 | Project metadata, file uploads |

All requests use HTTP Basic Auth with the shared `WEB_API_PASSWORD`.

## Git Integration

On first export of each project, the bridge initializes a git repository with a LaTeX-appropriate `.gitignore` and creates an initial commit. It also writes an `.overleaf-id` file mapping the disk directory back to the Overleaf project MongoDB ID:

```typescript
// mongo-watcher.ts:96-142
if (!fs.existsSync(gitDir)) {
    execSync("git init", execOpts);
    // Write .gitignore with LaTeX build artifacts + .overleaf-id
    execSync("git add -A", execOpts);
    execSync('git commit -m "Initial import from Overleaf"', execOpts);
}
```

This enables the Claude Code UI's built-in git panel to show diffs and history for each project.

## Source Files

| File | Role |
|------|------|
| `file-sync-bridge/src/index.ts` | Entry point: connects MongoDB, runs initial sync, starts watchers |
| `file-sync-bridge/src/mongo-watcher.ts` | MongoDB change streams, initial sync, git init, resilient stream wrapper |
| `file-sync-bridge/src/file-exporter.ts` | Fetches content from docstore/filestore, writes to disk |
| `file-sync-bridge/src/file-importer.ts` | Watches disk via chokidar, pushes changes to Overleaf APIs |
| `file-sync-bridge/src/path-resolver.ts` | Resolves Overleaf's nested folder tree to flat file paths |
