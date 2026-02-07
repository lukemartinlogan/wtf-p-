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

# Copy application source from fork (includes native skip-permissions support)
COPY claudecodeui/ .

# Build frontend
RUN npm run build

# Create writable directories for volumes
# /data/users/{userId}/ holds per-user HOME dirs (created at runtime by entrypoint + server)
RUN mkdir -p /overleaf-projects /data/users && chown -R node:node /overleaf-projects /data
RUN chown -R node:node /app

# Entrypoint: create user data dirs, drop to node user
COPY dockerfiles/docker-entrypoint.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh

ENV PORT=3001
EXPOSE 3001

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["npm", "run", "server"]
