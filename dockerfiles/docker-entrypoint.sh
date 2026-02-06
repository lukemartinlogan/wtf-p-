#!/bin/bash
# Copy credentials from mounted location to user-writable location.
# Docker bind mounts preserve host ownership, so the node user can't read
# files mounted as root. This script runs as root, copies the file, then
# drops to the node user for the main process.

CREDS_SRC="/tmp/claude-credentials/.credentials.json"
CREDS_DST="/home/node/.claude/.credentials.json"

if [ -f "$CREDS_SRC" ]; then
    mkdir -p /home/node/.claude
    cp "$CREDS_SRC" "$CREDS_DST"
    chown node:node /home/node/.claude /home/node/.claude/.credentials.json
    chmod 600 "$CREDS_DST"
fi

# Drop to node user and exec the main command
exec gosu node "$@"
