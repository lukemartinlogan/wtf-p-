# WTF-P+

Claude Code UI integrated as a bottom panel inside the Overleaf editor.

```
|               | text editor   |      |
| file explorer |---------------|  pdf |
|               | Claude Code   |      |
```

Runs entirely in Docker. No Overleaf source code is modified — all
integration is via nginx config overrides, a client-side injector script,
and a bidirectional file sync bridge.

## Architecture

```
Docker Compose
├── sharelatex        Overleaf Community Edition (port 80)
│   └── nginx injects <script> that creates the bottom panel
├── claude-code-ui    Claude Code web UI (port 3001)
│   └── Chat, shell, and file browser for AI-assisted editing
├── file-sync-bridge  MongoDB <-> disk sync
│   └── Keeps /overleaf-projects/ in sync with Overleaf's docstore
├── mongo             MongoDB 8.0 with replica set
└── redis             Redis 6.2
```

**Shared volume:** `overleaf-projects` is mounted by both `claude-code-ui`
and `file-sync-bridge`. Edits in the Overleaf editor sync to disk (via
MongoDB change streams on the `docs` collection), and edits from Claude
sync back to Overleaf (via the docstore API + document-updater cache
eviction).

## Prerequisites

- Docker and Docker Compose
- A Claude Code subscription (Max or Pro) — you need the OAuth credentials
- `gh` CLI (only for the initial GitHub repo setup)

## Setup

### 1. Clone with submodules

```bash
git clone --recurse-submodules https://github.com/<you>/wtf-p+.git
cd wtf-p+
```

Or if already cloned:

```bash
git submodule update --init --recursive
```

### 2. Authenticate Claude Code

If you haven't already, install and run Claude Code locally once to
generate your OAuth credentials:

```bash
npm install -g @anthropic-ai/claude-code
claude
```

This opens a browser window for authentication and writes credentials to
`~/.claude/.credentials.json`.

### 3. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
WEB_API_PASSWORD=pick-a-random-string
CLAUDE_CREDENTIALS_FILE=/home/youruser/.claude/.credentials.json
```

On Windows, use the full path:

```env
CLAUDE_CREDENTIALS_FILE=C:\Users\youruser\.claude\.credentials.json
```

If ports 80 or 3001 are already in use, set alternative ports:

```env
OVERLEAF_PORT=8081
CLAUDE_UI_PORT=3005
```

### 4. Start everything

```bash
docker compose up -d
```

First run will build the containers (takes a few minutes).

### 5. Create an Overleaf admin account

```bash
docker exec sharelatex /bin/bash -c "cd /overleaf/services/web && node modules/server-ce-scripts/scripts/create-user --admin --email=you@example.com"
```

Follow the password reset link in the output to set your password.

### 6. Open Overleaf

Navigate to `http://localhost` (or `http://localhost:OVERLEAF_PORT` if you
changed it). Create or open a project — the Claude Code panel appears at the
bottom of the editor.

## How it works

| Component | Purpose |
|-----------|---------|
| `nginx/overleaf.conf` | Stock Overleaf nginx config + 3 lines to inject `<script>` via `sub_filter` |
| `nginx/claude.conf` | Serves the injector script via `vhost-extras` |
| `nginx/claude-injector.js` | Client-side JS that creates a resizable bottom panel with an iframe to port 3001 |
| `file-sync-bridge/` | TypeScript service: watches MongoDB change streams (`projects` + `docs` collections), exports to disk, watches disk via chokidar, pushes back via docstore API |
| `patches/` | Small patches applied at Docker build time to enable `--dangerously-skip-permissions` in the containerized Claude CLI |
| `dockerfiles/` | Custom Dockerfiles and entrypoint script |

## Updating

```bash
git submodule update --remote
docker compose build
docker compose up -d
```

If the Claude Code UI upstream changes `server/claude-sdk.js` or
`server/index.js` significantly, the patches in `patches/` may need
updating.

## Troubleshooting

**Claude panel is blank:** Check that port 3001 is accessible. The iframe
loads directly from `hostname:3001`.

**PDF won't compile:** Ensure `SANDBOXED_COMPILES=false` is set (default in
this compose file). Sandboxed compiles require Server Pro + Docker socket.

**File sync is slow (Overleaf -> disk):** Content changes only appear on
disk when the document-updater flushes to docstore. Compiling a PDF triggers
a flush. The change stream debounce is 300ms.

**Claude can't edit files:** Check that file-sync-bridge is running as uid
1000 (`user: "1000:1000"` in compose).

**Shell says "cannot be used with root":** The container must run as
non-root. The entrypoint script handles this via `gosu node`.
