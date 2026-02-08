# Overleaf UI Injection

The Claude Code panel is injected into the Overleaf editor with zero modifications to Overleaf source code. The entire integration uses nginx configuration overrides and a client-side JavaScript injector.

## Injection Chain

```
Overleaf HTML response
    |
    v
nginx sub_filter appends <script> tag before </body>
    |
    v
Browser loads /claude-injector.js
    |
    v
Injector detects /project/{id} URL pattern
    |
    v
Injector reads Overleaf <meta> tags for user identity
    |
    v
Creates resizable bottom panel with iframe pointing to Claude Code UI
```

## Step 1: Nginx Script Tag Injection

The stock Overleaf nginx config is replaced with a custom one that adds a `sub_filter` directive. This appends a `<script>` tag to every HTML response, right before the closing `</body>`:

```nginx
# nginx/overleaf.conf:24-26
sub_filter_once on;
sub_filter_types text/html;
sub_filter '</body>' '<script src="/claude-injector.js" defer></script></body>';
```

The config is mounted as a bind volume — no image rebuild needed:

```yaml
# docker-compose.yml
sharelatex:
  volumes:
    - ./nginx/overleaf.conf:/etc/nginx/sites-enabled/overleaf.conf
```

## Step 2: Serving the Injector Script

A second nginx config snippet (`nginx/claude.conf`) serves the injector JavaScript file from disk:

```nginx
# nginx/claude.conf
location = /claude-injector.js {
    alias /etc/nginx/claude-injector.js;
    add_header Content-Type application/javascript;
    add_header Cache-Control "no-cache";
}
```

This is loaded via Overleaf's `vhost-extras` include mechanism (line 86 of `overleaf.conf`):

```yaml
# docker-compose.yml
sharelatex:
  volumes:
    - ./nginx/claude.conf:/etc/nginx/vhost-extras/overleaf/claude.conf
    - ./nginx/claude-injector.js:/etc/nginx/claude-injector.js.tpl:ro
```

Note that the injector is mounted as a `.tpl` template file. At container startup, a Phusion init script templates the Claude UI port number into the final file.

## Step 3: Port Templating at Startup

The Overleaf container (based on phusion/baseimage) runs init scripts from `/etc/my_init.d/` at startup. A small script (`scripts/inject-claude-port.sh`) replaces the hardcoded port `:3001` with the configured `CLAUDE_UI_PORT`:

```bash
# scripts/inject-claude-port.sh
CLAUDE_UI_PORT="${CLAUDE_UI_PORT:-3001}"
if [ -f /etc/nginx/claude-injector.js.tpl ]; then
    sed "s/:3001/:${CLAUDE_UI_PORT}/g" \
        /etc/nginx/claude-injector.js.tpl > /etc/nginx/claude-injector.js
fi
```

Mounted as:

```yaml
- ./scripts/inject-claude-port.sh:/etc/my_init.d/50-inject-claude-port.sh
```

## Step 4: The Injector Script

The injector (`nginx/claude-injector.js`, ~260 lines) runs client-side in the browser. It:

### 4a. Detects Editor Pages

Only activates on Overleaf project editor URLs (`/project/{24-char hex id}`):

```javascript
const PROJECT_URL_RE = /^\/project\/([a-f0-9]{24})$/;
const match = window.location.pathname.match(PROJECT_URL_RE);
if (!match) return;
const projectId = match[1];
```

### 4b. Extracts User Identity

Reads the Overleaf user's MongoDB ID from `<meta>` tags that Overleaf already renders (see [multi-user-isolation.md](./multi-user-isolation.md)):

```javascript
var userMeta = document.querySelector('meta[name="ol-user_id"]');
var userId = userMeta ? userMeta.getAttribute("content") : "default";
```

### 4c. Waits for the Editor DOM

Uses a `MutationObserver` to wait for the CodeMirror editor to appear (Overleaf is a React SPA, so the DOM is built asynchronously):

```javascript
observer = new MutationObserver(function () {
    if (document.querySelector(".cm-editor") ||
        document.querySelector(".ide-redesign-editor-container")) {
        injectPanel();
        observer.disconnect();
    }
});
observer.observe(document.body, { childList: true, subtree: true });
```

### 4d. Creates the Panel Layout

Reparents the Overleaf editor into a flex container and adds a resizable bottom panel:

```
┌──────────────────────────────────────────┐
│                                          │
│           Overleaf Editor                │
│         (flex: 1, overflow: hidden)      │
│                                          │
├──────── resize handle (4px) ─────────────┤
│ Claude Code  [header 28px]            ▼  │
│ ┌──────────────────────────────────────┐ │
│ │  iframe → claude-code-ui:3001       │ │
│ │  /?project={id}&user={userId}       │ │
│ └──────────────────────────────────────┘ │
└──────────────────────────────────────────┘
```

The panel supports:
- **Drag resize** — click and drag the handle to adjust height
- **Collapse/expand** — click the toggle button or double-click the header
- **State persistence** — height and collapsed state saved to `localStorage`

### 4e. Loads Claude Code UI in an iframe

```javascript
iframe.src = protocol + "//" + hostname + ":3001/?project=" + projectId
    + "&user=" + encodeURIComponent(userId);
iframe.setAttribute("allow", "clipboard-read; clipboard-write");
```

The iframe points directly to the Claude Code UI service on its own port (not proxied through Overleaf's nginx) to avoid path rewriting issues.

## Required Overleaf Configuration

One Overleaf environment variable must be set to allow the cross-origin iframe:

```yaml
# docker-compose.yml
sharelatex:
  environment:
    OVERLEAF_CSP_ENABLED: "false"   # Allow Claude Code UI iframe
```

Without this, the browser's Content Security Policy would block the iframe from loading.

## Files Involved

| File | Purpose |
|------|---------|
| `nginx/overleaf.conf` | Full Overleaf nginx config with `sub_filter` injection |
| `nginx/claude.conf` | Serves `/claude-injector.js` via `vhost-extras` |
| `nginx/claude-injector.js` | Client-side panel injector (~260 lines) |
| `scripts/inject-claude-port.sh` | Phusion init script, templates port number |
| `docker-compose.yml` | Bind-mounts all the above into the sharelatex container |
