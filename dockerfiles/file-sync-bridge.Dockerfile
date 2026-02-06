FROM node:20-bookworm-slim

WORKDIR /app

COPY file-sync-bridge/package*.json ./
RUN npm install --production=false

COPY file-sync-bridge/tsconfig.json ./
COPY file-sync-bridge/src/ ./src/

RUN npm run build

CMD ["npm", "start"]
