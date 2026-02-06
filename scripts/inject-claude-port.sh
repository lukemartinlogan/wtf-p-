#!/bin/bash
# Replace port placeholder in Claude injector script
# Runs as a phusion/baseimage init script (/etc/my_init.d/)
CLAUDE_UI_PORT="${CLAUDE_UI_PORT:-3001}"
if [ -f /etc/nginx/claude-injector.js.tpl ]; then
    sed "s/:3001/:${CLAUDE_UI_PORT}/g" /etc/nginx/claude-injector.js.tpl > /etc/nginx/claude-injector.js
fi
