#!/bin/bash
# Create per-user data directory and drop to node user.
# Each Overleaf user gets their own HOME under /data/users/{userId}/
# with isolated Claude credentials and session data.

mkdir -p /data/users
chown -R node:node /data/users

# Drop to node user and exec the main command
exec gosu node "$@"
