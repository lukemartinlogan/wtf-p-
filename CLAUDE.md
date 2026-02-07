# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

WTF-P+ integrates Claude Code UI as a resizable bottom panel inside the Overleaf LaTeX editor. It runs entirely in Docker with **zero modifications to Overleaf source code** — all integration is via nginx config overrides, a client-side injector script, and a bidirectional file-sync bridge.

## Architecture

Five Docker Compose services:

- **sharelatex** — Stock Overleaf Community Edition. Nginx `sub_filter` injects a `<script>` tag that loads the panel injector.
- **claude-code-ui** — Forked Claude Code web UI (terminal + git panel + sessions). Stripped of chat/SDK, Cursor, Codex, TaskMaster, MCP, and i18n. Built from `claudecodeui/` submodule (fork of siteboon/claudecodeui) with native `CLAUDE_SKIP_PERMISSIONS` support — no build-time patches.
- **file-sync-bridge** — TypeScript service providing bidirectional sync between Overleaf's MongoDB and disk. Uses MongoDB change streams (requires replica set) for Overleaf→disk and chokidar for disk→Overleaf. Shares network namespace with sharelatex to reach internal Overleaf services (docstore :3016, filestore :3009, doc-updater :3003, web API :4000). Initializes git repos and writes `.overleaf-id` files on project export.
- **mongo** — MongoDB 8.0 with replica set `overleaf`.
- **redis** — Redis 6.2.

**Shared volume:** `overleaf-projects` is mounted by both `claude-code-ui` and `file-sync-bridge`. This is the bidirectional sync point.

**Sync flow:**
- Overleaf→disk: MongoDB change streams on `projects` and `docs` collections trigger export via docstore/filestore APIs (300ms debounce)
- Disk→Overleaf: chokidar watches disk, pushes updates via docstore API + doc-updater cache flush (500ms debounce)
- Loop prevention: `exportingPaths` set marks files being written by the exporter so the importer skips them

**Multi-user support:**
- The injector extracts the Overleaf user ID from `<meta name="ol-user_id">` and passes it as `?user=` to the iframe
- The server creates per-user HOME dirs at `/data/users/{userId}/` with isolated `.claude/` credentials
- PTY sessions spawn with `HOME=/data/users/{userId}` so each user gets separate Claude auth
- First-time users authenticate via the Claude CLI auth URL (auto-opened in browser)

**Project auto-selection:**
- `.overleaf-id` files written by file-sync-bridge map disk dirs to MongoDB project IDs
- `GET /api/projects/resolve-overleaf?id=<mongoId>` scans WORKSPACES_ROOT for matching `.overleaf-id`
- App.jsx reads `?project=` from iframe URL on mount, resolves it, and auto-selects the project

## Git Submodules

- `overleaf/` — [overleaf/toolkit](https://github.com/overleaf/toolkit)
- `claudecodeui/` — [JaimeCernuda/claudecodeui](https://github.com/JaimeCernuda/claudecodeui) (fork)

Clone with `--recurse-submodules` or run `git submodule update --init --recursive`.

## Build & Run Commands

```bash
# Build and start all services
docker compose up -d --build

# Rebuild a single service
docker compose build file-sync-bridge
docker compose up -d file-sync-bridge

# View logs
docker compose logs -f                    # all services
docker compose logs -f file-sync-bridge   # single service

# Stop everything
docker compose down

# Create Overleaf admin user
docker exec sharelatex /bin/bash -c "cd /overleaf/services/web && node modules/server-ce-scripts/scripts/create-user --admin --email=you@example.com"

# Update submodules
git submodule update --remote
```

## file-sync-bridge Development

The only custom service with source code to modify regularly. TypeScript compiled with `tsc`.

```bash
# Install dependencies locally (for IDE support)
cd file-sync-bridge && npm install

# Build TypeScript
cd file-sync-bridge && npm run build

# Rebuild and restart just the bridge
docker compose build file-sync-bridge && docker compose up -d file-sync-bridge
```

**Source layout:**
- `src/index.ts` — Entry point: connects to MongoDB, runs initial sync, starts change stream + file watcher
- `src/mongo-watcher.ts` — MongoDB change stream listener, initial full sync, per-project export orchestration. Initializes git repos with `.gitignore` and creates initial commits. Writes `.overleaf-id` metadata files.
- `src/file-exporter.ts` — Fetches doc/file content from Overleaf internal APIs, writes to disk
- `src/file-importer.ts` — Watches disk via chokidar, pushes changes back to Overleaf via docstore API + doc-updater flush. Ignores `.overleaf-id` and dotfiles (`.git`).
- `src/path-resolver.ts` — Resolves Overleaf's nested folder tree to flat file paths and vice versa

## Nginx / Injector

- `nginx/overleaf.conf` — Full Overleaf nginx config with `sub_filter` to inject `<script>` before `</body>`
- `nginx/claude.conf` — Serves `/claude-injector.js` via `vhost-extras`
- `nginx/claude-injector.js` — Client-side JS that detects editor pages (`/project/{id}`), extracts Overleaf user ID from meta tags, and creates a resizable iframe panel with `?project=<id>&user=<userId>`. State persisted to localStorage.
- `scripts/inject-claude-port.sh` — Phusion `my_init.d` script that templates the port number into the injector at container startup

## Configuration

All configuration is in `.env` (copy from `.env.example`):
- `WEB_API_PASSWORD` — Shared auth between sharelatex and file-sync-bridge (required)
- `OVERLEAF_PORT` / `CLAUDE_UI_PORT` — External port overrides (default 80/3001)
- `SHARELATEX_DATA_PATH` / `MONGO_DATA_PATH` / `REDIS_DATA_PATH` — Persistent data directories

No `CLAUDE_CREDENTIALS_FILE` needed — each user authenticates individually via Claude CLI on first use.

## Key Constraints

- file-sync-bridge runs as uid 1000 and shares network namespace with sharelatex (`network_mode: "service:sharelatex"`) — it has no exposed ports of its own
- MongoDB must run as a replica set for change streams to work
- CSP is disabled (`OVERLEAF_CSP_ENABLED=false`) to allow the cross-origin iframe
- The claude-code-ui container uses `gosu` to drop from root to node user, then creates per-user HOME dirs at runtime
- `CLAUDE_SKIP_PERMISSIONS=true` is set in docker-compose.yml and handled natively in the fork's source code
