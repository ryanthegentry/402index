# Built for the Railway `router` service (root = router/, direct `railway up`).
# Two-stage build keeps TypeScript/native build tools out of the runtime image
# while bundling restic (>= 0.18.0 on Debian Trixie) and ca-certificates for
# in-container SQLite backups. Runs as root for Railway /data volume parity.
FROM node:22-trixie-slim AS builder
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-trixie-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends restic ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
ENV NODE_ENV=production
# Railway routes and healthchecks the exposed port; keep in sync with PORT
EXPOSE 8080
CMD ["node", "dist/index.js"]
