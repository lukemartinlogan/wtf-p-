FROM node:20-bookworm

# Native compilation dependencies for node-pty, better-sqlite3, bcrypt
RUN apt-get update && apt-get install -y \
    python3 make g++ git gosu \
    && rm -rf /var/lib/apt/lists/*

# Install Claude Code CLI for shell/agent features
RUN npm install -g @anthropic-ai/claude-code

WORKDIR /app

# Install dependencies first (Docker layer caching)
COPY claudecodeui/package*.json ./
RUN npm ci

# Copy application source from submodule
COPY claudecodeui/ .

# Apply container-mode patches (bypass permissions via env var)
COPY patches/apply-skip-permissions.sh /tmp/
RUN sed -i 's/\r$//' /tmp/apply-skip-permissions.sh && \
    bash /tmp/apply-skip-permissions.sh && \
    rm /tmp/apply-skip-permissions.sh

# Build frontend
RUN npm run build

# Pre-accept bypass permissions for 'node' user (uid 1000)
# Claude CLI refuses --dangerously-skip-permissions as root
RUN echo '{"bypassPermissionsModeAccepted":true}' > /home/node/.claude.json && \
    mkdir -p /home/node/.claude && \
    chown -R node:node /home/node/.claude /home/node/.claude.json

# Create writable directories for volumes
RUN mkdir -p /overleaf-projects /data && chown node:node /overleaf-projects /data
RUN chown -R node:node /app

# Entrypoint: copy credentials from bind mount, drop to node user
COPY dockerfiles/docker-entrypoint.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh

ENV PORT=3001
EXPOSE 3001

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["npm", "run", "server"]
