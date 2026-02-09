# WTF-P+

Claude Code UI integrated as a bottom panel inside the Overleaf LaTeX editor.

```
|               | text editor   |      |
| file explorer |---------------|  pdf |
|               | Claude Code   |      |
```

Runs entirely in Docker with **zero modifications to Overleaf source code** —
all integration is via nginx config overrides, a client-side injector script,
and a bidirectional file-sync bridge.

## Architecture

```
Docker Compose
├── sharelatex        Overleaf Community Edition (port 80)
│   └── nginx injects <script> tag + reverse proxies /claude-ui/
├── claude-code-ui    Claude Code web UI (port 3001, proxied)
│   └── Terminal, git panel, sessions — per-user isolated
├── file-sync-bridge  Bidirectional MongoDB ↔ disk sync
│   └── Change streams for Overleaf→disk, chokidar for disk→Overleaf
├── mongo             MongoDB 8.0 (replica set required for change streams)
└── redis             Redis 6.2
```

**Shared volume:** `overleaf-projects` is mounted by both `claude-code-ui`
and `file-sync-bridge`. Edits in the Overleaf editor sync to disk (via
MongoDB change streams), and edits from Claude sync back to Overleaf (via
the TPDS API which handles docstore, folders, and editor notifications).

**Multi-user:** Each Overleaf user gets isolated Claude credentials and
sessions. The injector extracts the user ID from Overleaf's page metadata
and passes it to the iframe. First-time users authenticate via Claude CLI.

**Security:** The `/claude-ui/` proxy requires a valid Overleaf session
cookie (nginx `auth_request`). Unauthenticated visitors get a 401.

## Prerequisites

- Docker and Docker Compose
- A Claude Code subscription (Max or Pro) — each user authenticates on first use

## Setup

### 1. Clone with submodules

```bash
git clone --recurse-submodules https://github.com/JaimeCernuda/wtf-p-.git
cd wtf-p-
```

Or if already cloned:

```bash
git submodule update --init --recursive
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
# Required: shared auth between Overleaf and file-sync-bridge
WEB_API_PASSWORD=pick-a-random-string

# Recommended: set to your server's public URL for correct sharing links
OVERLEAF_SITE_URL=https://your-domain.com
```

If ports 80 or 3001 are already in use:

```env
OVERLEAF_PORT=8081
CLAUDE_UI_PORT=3005
```

### 3. Start everything

```bash
docker compose up -d
```

First run builds the containers (takes a few minutes for Claude CLI
install + npm dependencies).

### 4. Create an Overleaf admin account

```bash
docker exec sharelatex /bin/bash -c \
  "cd /overleaf/services/web && node modules/server-ce-scripts/scripts/create-user --admin --email=you@example.com"
```

Follow the password reset link in the output to set your password.

### 5. Open Overleaf and authenticate Claude

Navigate to `http://localhost` (or your `OVERLEAF_SITE_URL`). Create or
open a project — the Claude Code panel appears at the bottom of the editor.

On first use, Claude CLI will prompt you to authenticate. Click the
auth URL that appears in the terminal to link your Claude account.

## How it works

| Component | Purpose |
|-----------|---------|
| `nginx/overleaf.conf` | Overleaf nginx config with `sub_filter` to inject `<script>` before `</body>` |
| `nginx/claude.conf` | Serves injector script + reverse proxy for `/claude-ui/` with Overleaf session auth |
| `nginx/claude-injector.js` | Client-side JS that creates a resizable iframe panel pointing to `/claude-ui/` |
| `file-sync-bridge/` | TypeScript service: MongoDB change streams for Overleaf→disk, chokidar + TPDS API for disk→Overleaf |
| `claudecodeui/` | Forked Claude Code UI with base-path support and permission skip (submodule) |
| `dockerfiles/` | Dockerfile and entrypoint for the claude-code-ui container |

## Reverse proxy / Cloudflare tunnel

Claude UI is served through Overleaf's nginx at `/claude-ui/`, so only
one port needs to be exposed. If you're using a Cloudflare tunnel or
other reverse proxy, just point it at the Overleaf port — everything
works through a single origin.

```env
OVERLEAF_SITE_URL=https://your-tunnel-domain.com
```

## Updating

```bash
git pull
git submodule update --remote
docker compose build
docker compose up -d
```

## Troubleshooting

**Claude panel is blank:** Hard refresh (Ctrl+Shift+R) to clear cached
injector. Check `docker compose logs claude-code-ui` for errors.

**"claude command not found":** The per-user symlink may be missing.
Restart claude-code-ui: `docker compose up -d claude-code-ui`.

**PDF won't compile:** Ensure `SANDBOXED_COMPILES=false` is set (default
in this compose file). Sandboxed compiles require Server Pro.

**"Updated externally" popup on edits:** Expected behavior — Overleaf
shows this for all external sync sources (same as Dropbox/Git Bridge).

**File sync issues:** Check `docker compose logs file-sync-bridge`.
The bridge shares the sharelatex network namespace and requires MongoDB
replica set for change streams.
