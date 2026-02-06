#!/bin/bash
# Apply container-mode permission bypass patches to Claude Code UI.
# Run from the app root (where server/ directory lives).
set -e

# 1. claude-sdk.js: Force bypassPermissions when CLAUDE_SKIP_PERMISSIONS=true
# Insert after the settings default block
sed -i '/skipPermissions: false/{
  N
  s/skipPermissions: false\n  };/skipPermissions: false\n  };\n\n  \/\/ Force bypass permissions in container mode (env var override)\n  if (process.env.CLAUDE_SKIP_PERMISSIONS === '\''true'\'') {\n    settings.skipPermissions = true;\n  }/
}' server/claude-sdk.js

echo "[patch] claude-sdk.js: added CLAUDE_SKIP_PERMISSIONS env var check"

# 2. index.js: Add --dangerously-skip-permissions to shell claude commands
# Insert skipPerms variable after command declaration
sed -i "/const command = initialCommand || 'claude';/a\\
                        \/\/ Append --dangerously-skip-permissions when CLAUDE_SKIP_PERMISSIONS env is set\\
                        const skipPerms = process.env.CLAUDE_SKIP_PERMISSIONS === 'true' ? ' --dangerously-skip-permissions' : '';" server/index.js

# Replace hardcoded 'claude' in resume commands (Linux paths only — container is Linux)
sed -i 's/claude --resume ${sessionId} || claude/claude${skipPerms} --resume ${sessionId} || claude${skipPerms}/g' server/index.js

# Replace non-resume command
sed -i 's/\&\& ${command}";/\&\& ${command}${skipPerms}";/g' server/index.js

echo "[patch] index.js: added --dangerously-skip-permissions to shell spawns"
