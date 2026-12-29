# Two-stage production image for the Railway `402index` service.
# Keeps native build tools out of the runtime image while bundling restic
# (>= 0.18.0 on Debian Trixie) and ca-certificates for in-container SQLite backups.
# Intentionally runs as root so existing root:root Railway /data volumes remain writable.
FROM node:22-trixie-slim AS builder
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-trixie-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends restic ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY src ./src
COPY listings ./listings
COPY public ./public
COPY SKILL.md ./SKILL.md
COPY scripts ./scripts
ENV NODE_ENV=production
CMD ["node", "src/server.js"]
