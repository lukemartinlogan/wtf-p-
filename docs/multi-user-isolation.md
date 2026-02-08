# Multi-User Isolation

Each Overleaf user gets a fully isolated Claude Code environment — separate credentials, session history, and configuration. New users are provisioned automatically on first use; no manual setup required.

## How It Works

Three components cooperate to identify the user and create their isolated environment:

### 1. User Identity Extraction (client-side)

The injector script (`nginx/claude-injector.js`) reads the Overleaf user ID from a `<meta>` tag that Overleaf already renders on every page:

```javascript
// nginx/claude-injector.js:14-20
var userMeta = document.querySelector('meta[name="ol-user_id"]');
var userId = userMeta ? userMeta.getAttribute("content") : null;
if (!userId) {
    var altMeta = document.querySelector('meta[name="ol-userId"]');
    userId = altMeta ? altMeta.getAttribute("content") : "default";
}
```

The user ID is passed to Claude Code UI via the iframe URL query parameter:

```
iframe.src = "http://{hostname}:3001/?project={projectId}&user={userId}"
```

No Overleaf code is modified. The `<meta>` tag is part of Overleaf's standard page rendering.

### 2. Frontend Forwarding (WebSocket)

The Claude Code UI frontend (`claudecodeui/src/components/Shell.jsx`) reads the `?user=` query parameter and includes it in the WebSocket `init` message sent to the server when a terminal session starts:

```javascript
ws.send(JSON.stringify({
    type: 'init',
    projectPath: selectedProject.fullPath,
    sessionId: selectedSession?.id,
    userId: userId,
    // ...
}));
```

### 3. Per-User HOME Directory (server-side)

The Express server (`claudecodeui/server/index.js:895-911`) handles the `init` message by creating an isolated HOME directory for the user:

```javascript
const userId = data.userId || 'default';
const userHome = path.join('/data/users', userId);

// Create .claude directory for credentials and config
await fsPromises.mkdir(path.join(userHome, '.claude'), { recursive: true });

// Pre-accept permissions bypass so Claude CLI doesn't prompt
const claudeJsonPath = path.join(userHome, '.claude.json');
try {
    await fsPromises.access(claudeJsonPath);
} catch {
    await fsPromises.writeFile(claudeJsonPath,
        '{"bypassPermissionsModeAccepted":true}', 'utf-8');
}
```

The PTY process is then spawned with this user-specific HOME:

```javascript
shellProcess = pty.spawn(shell, shellArgs, {
    cwd: userHome,
    env: {
        ...process.env,
        HOME: userHome,        // Claude CLI stores credentials here
        TERM: 'xterm-256color',
        // ...
    }
});
```

## What Each User Gets

When a new Overleaf user opens the Claude panel for the first time, the system automatically creates:

```
/data/users/{userId}/
  .claude.json                    # Pre-accepted permissions bypass
  .claude/
    .credentials.json             # Created after first Claude auth
    settings.json                 # User-specific Claude settings
    projects/                     # Session history per project
      -overleaf-projects-{name}/
        {session-id}.jsonl        # Conversation logs
```

## Session Key Isolation

PTY sessions are keyed by user ID to prevent cross-user session sharing:

```javascript
// claudecodeui/server/index.js:923
ptySessionKey = `${userId}_${projectPath}_${sessionId || 'default'}${commandSuffix}`;
```

This means two users working on the same Overleaf project get completely separate terminal sessions.

## First-Time Authentication Flow

1. User opens an Overleaf project — the Claude panel appears at the bottom
2. The server spawns `claude --dangerously-skip-permissions` with `HOME=/data/users/{userId}`
3. No credentials found — Claude CLI prints an authentication URL in the terminal
4. The URL is detected by the server's `OPEN_URL:` pattern matcher and sent to the frontend via WebSocket
5. The frontend opens the auth page in a new browser tab
6. User authenticates with their Anthropic account
7. Credentials are saved to `/data/users/{userId}/.claude/.credentials.json`
8. All subsequent sessions for this user reuse these credentials automatically

## Docker Infrastructure

The `/data/users/` directory tree lives on a Docker named volume (`claude-data`), persisted across container restarts:

```yaml
# docker-compose.yml
claude-code-ui:
  volumes:
    - claude-data:/data     # /data/users/{userId}/ persists here
```

The container entrypoint (`dockerfiles/docker-entrypoint.sh`) ensures the directory exists and is owned by the `node` user:

```bash
mkdir -p /data/users
chown -R node:node /data/users
exec gosu node "$@"
```

## Adding New Users

Fully automatic. The sequence is:

1. Create a new user account in Overleaf (via admin panel or CLI)
2. User logs into Overleaf and opens any project
3. The Claude panel iframe loads with `?user={newUserId}`
4. Server receives the `init` WebSocket message, calls `mkdir -p /data/users/{newUserId}/.claude`
5. User sees Claude CLI in the terminal, authenticates with their own Anthropic account
6. Done — the user now has an isolated Claude environment

No configuration changes, no container restarts, no admin intervention needed.
