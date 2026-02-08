#!/bin/bash
# Copy Claude injector template to final location.
# Previously replaced port placeholders; now the injector uses same-origin
# reverse proxy (/claude-ui/) so no substitution is needed.
# Runs as a phusion/baseimage init script (/etc/my_init.d/)
if [ -f /etc/nginx/claude-injector.js.tpl ]; then
    cp /etc/nginx/claude-injector.js.tpl /etc/nginx/claude-injector.js
fi
