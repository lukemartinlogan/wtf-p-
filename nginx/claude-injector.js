// Claude Code Panel Injector for Overleaf
// Injects a resizable bottom panel containing Claude Code UI into the Overleaf editor
(function () {
  "use strict";

  // Only activate on project editor pages (/project/{id})
  const PROJECT_URL_RE = /^\/project\/([a-f0-9]{24})$/;
  const match = window.location.pathname.match(PROJECT_URL_RE);
  if (!match) return;

  const projectId = match[1];

  // Extract Overleaf user identity from page metadata
  var userMeta = document.querySelector('meta[name="ol-user_id"]');
  var userId = userMeta ? userMeta.getAttribute("content") : null;
  // Fallback: try alternative meta name used in some Overleaf versions
  if (!userId) {
    var altMeta = document.querySelector('meta[name="ol-userId"]');
    userId = altMeta ? altMeta.getAttribute("content") : "default";
  }

  const STORAGE_KEY = "claude-panel-state";
  const DEFAULT_HEIGHT = 250;
  const MIN_HEIGHT = 100;
  const HEADER_HEIGHT = 28;

  /** Load persisted panel state from localStorage */
  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {
      // ignore
    }
    return { height: DEFAULT_HEIGHT, collapsed: false };
  }

  /** Save panel state to localStorage */
  function saveState(state) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (_) {
      // ignore
    }
  }

  let state = loadState();
  let panelWrapper = null;
  let observer = null;

  /** Create and inject the Claude Code bottom panel */
  function injectPanel() {
    if (panelWrapper) return; // already injected

    // Find the editor container — try the IDE redesign class first, then CodeMirror
    const editorContainer =
      document.querySelector(".ide-redesign-editor-container") ||
      document.querySelector(".editor-container") ||
      (function () {
        const cm = document.querySelector(".cm-editor");
        return cm ? cm.closest("[class*='editor']") || cm.parentElement : null;
      })();

    if (!editorContainer) return;

    // Find the parent that we can wrap
    const parent = editorContainer.parentElement;
    if (!parent || parent.id === "claude-panel-wrapper") return;

    // Create wrapper
    panelWrapper = document.createElement("div");
    panelWrapper.id = "claude-panel-wrapper";
    panelWrapper.style.cssText =
      "display:flex; flex-direction:column; height:100%; width:100%; overflow:hidden;";

    // Reparent the editor into our wrapper
    const editorArea = document.createElement("div");
    editorArea.id = "claude-editor-area";
    editorArea.style.cssText = "flex:1; overflow:hidden; min-height:0;";

    parent.insertBefore(panelWrapper, editorContainer);
    editorArea.appendChild(editorContainer);
    panelWrapper.appendChild(editorArea);

    // Resize handle
    const handle = document.createElement("div");
    handle.id = "claude-resize-handle";
    handle.style.cssText =
      "height:4px; cursor:row-resize; background:#333; flex-shrink:0; user-select:none;";
    panelWrapper.appendChild(handle);

    // Panel container
    const panel = document.createElement("div");
    panel.id = "claude-panel";
    panel.style.cssText = `height:${state.collapsed ? HEADER_HEIGHT : state.height}px; min-height:${HEADER_HEIGHT}px; flex-shrink:0; display:flex; flex-direction:column; background:#1e1e1e; overflow:hidden;`;
    panelWrapper.appendChild(panel);

    // Panel header
    const header = document.createElement("div");
    header.id = "claude-panel-header";
    header.style.cssText =
      "display:flex; align-items:center; justify-content:space-between; height:" +
      HEADER_HEIGHT +
      "px; padding:0 10px; background:#1e1e1e; border-top:1px solid #444; flex-shrink:0; cursor:default; user-select:none;";

    const title = document.createElement("span");
    title.textContent = "Claude Code";
    title.style.cssText = "color:#ccc; font-size:12px; font-weight:600;";

    const toggleBtn = document.createElement("button");
    toggleBtn.id = "claude-toggle";
    toggleBtn.textContent = state.collapsed ? "\u25B2" : "\u25BC";
    toggleBtn.title = state.collapsed ? "Expand" : "Collapse";
    toggleBtn.style.cssText =
      "background:none; border:none; color:#ccc; font-size:14px; cursor:pointer; padding:2px 6px; line-height:1;";

    header.appendChild(title);
    header.appendChild(toggleBtn);
    panel.appendChild(header);

    // Iframe
    const iframe = document.createElement("iframe");
    iframe.id = "claude-iframe";
    // Load Claude Code UI directly on port 3001 (avoids proxy path rewriting issues)
    iframe.src =
      window.location.protocol +
      "//" +
      window.location.hostname +
      ":3001/?project=" +
      projectId +
      "&user=" +
      encodeURIComponent(userId);
    iframe.style.cssText =
      "width:100%; flex:1; border:none; background:#1e1e1e;" +
      (state.collapsed ? "display:none;" : "");
    iframe.setAttribute("allow", "clipboard-read; clipboard-write");
    panel.appendChild(iframe);

    // Toggle collapse/expand
    function togglePanel() {
      state.collapsed = !state.collapsed;
      if (state.collapsed) {
        panel.style.height = HEADER_HEIGHT + "px";
        iframe.style.display = "none";
        toggleBtn.textContent = "\u25B2";
        toggleBtn.title = "Expand";
      } else {
        panel.style.height = state.height + "px";
        iframe.style.display = "";
        toggleBtn.textContent = "\u25BC";
        toggleBtn.title = "Collapse";
      }
      saveState(state);
    }
    toggleBtn.addEventListener("click", togglePanel);
    header.addEventListener("dblclick", togglePanel);

    // Drag resize
    let dragging = false;
    let startY = 0;
    let startHeight = 0;

    handle.addEventListener("mousedown", function (e) {
      e.preventDefault();
      dragging = true;
      startY = e.clientY;
      startHeight = panel.offsetHeight;
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";

      // Prevent iframe from stealing mouse events during drag
      iframe.style.pointerEvents = "none";
    });

    document.addEventListener("mousemove", function (e) {
      if (!dragging) return;
      const delta = startY - e.clientY;
      const newHeight = Math.max(MIN_HEIGHT, startHeight + delta);
      panel.style.height = newHeight + "px";
      state.height = newHeight;
      state.collapsed = false;
      iframe.style.display = "";
      toggleBtn.textContent = "\u25BC";
      toggleBtn.title = "Collapse";
    });

    document.addEventListener("mouseup", function () {
      if (!dragging) return;
      dragging = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      iframe.style.pointerEvents = "";
      saveState(state);
    });
  }

  /** Remove panel on navigation away from editor */
  function cleanupPanel() {
    if (!panelWrapper) return;
    const editorArea = document.getElementById("claude-editor-area");
    if (editorArea && editorArea.firstChild) {
      panelWrapper.parentElement.insertBefore(
        editorArea.firstChild,
        panelWrapper
      );
    }
    panelWrapper.remove();
    panelWrapper = null;
  }

  /** Wait for the editor DOM to be ready, then inject */
  function waitForEditor() {
    // Try immediately
    if (
      document.querySelector(".cm-editor") ||
      document.querySelector(".ide-redesign-editor-container")
    ) {
      injectPanel();
      return;
    }

    // Watch for DOM changes until the editor appears
    observer = new MutationObserver(function () {
      if (
        document.querySelector(".cm-editor") ||
        document.querySelector(".ide-redesign-editor-container")
      ) {
        injectPanel();
        if (observer) {
          observer.disconnect();
          observer = null;
        }
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    // Safety timeout — stop watching after 30 seconds
    setTimeout(function () {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    }, 30000);
  }

  // Start when DOM is ready
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", waitForEditor);
  } else {
    waitForEditor();
  }

  // Cleanup on SPA navigation
  window.addEventListener("popstate", function () {
    if (!PROJECT_URL_RE.test(window.location.pathname)) {
      cleanupPanel();
    }
  });
})();
