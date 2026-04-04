FROM node:20-bookworm

# Native compilation dependencies for node-pty, better-sqlite3, bcrypt
# Also install Python 3 and pip for general scripting and AI tools
RUN apt-get update && apt-get install -y \
    python3 python3-pip make g++ git gosu curl \
    && rm -rf /var/lib/apt/lists/*

# Install Claude Code CLI via native installer
# Make /root world-executable so node user can follow the symlink chain
# (native installer puts binary at /root/.local/share/claude/versions/<ver>)
RUN curl -fsSL https://claude.ai/install.sh | bash \
    && chmod a+x /root /root/.local /root/.local/bin /root/.local/share /root/.local/share/claude /root/.local/share/claude/versions

# Install wtf-p globally for AI-powered academic writing in Overleaf
RUN npm install -g wtf-p

WORKDIR /app

# Install dependencies first (Docker layer caching)
COPY claudecodeui/package*.json ./
RUN npm ci

# Copy application source from fork (includes native skip-permissions support)
COPY claudecodeui/ .

# Build frontend with platform mode (bypasses Claude Code UI's own auth)
# VITE_BASE_PATH sets the base URL for all assets/API/WS paths (reverse proxy prefix)
# VITE_WORKSPACES_ROOT sets the default workspace directory for platform mode
ENV VITE_IS_PLATFORM=true
ENV VITE_BASE_PATH=/claude-ui/
ENV VITE_WORKSPACES_ROOT=/overleaf-projects
RUN npm run build

# Create writable directories for volumes and fix ownership
# /data/users/{userId}/ holds per-user HOME dirs (created at runtime by entrypoint + server)
# Only chown directories that need write access at runtime — skip the full /app tree
RUN mkdir -p /overleaf-projects /data/users \
    && chown -R node:node /overleaf-projects /data \
    && chown node:node /app

# Entrypoint: create user data dirs, drop to node user
COPY dockerfiles/docker-entrypoint.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh

ENV PORT=3001
EXPOSE 3001

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["npm", "run", "server"]
