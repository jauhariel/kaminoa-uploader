# syntax=docker/dockerfile:1

# ---- Tahap 1: install dependency produksi ----
FROM oven/bun:1.5.0-slim AS deps
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ---- Tahap 2: runtime ----
FROM oven/bun:1.5.0-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=5264 \
    HOST=0.0.0.0

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY views ./views

# Folder unggahan harus bisa ditulis oleh user non-root `bun`.
# Mount volume persisten Dokploy ke /app/uploads agar file bertahan saat redeploy.
RUN mkdir -p uploads/temp uploads/chunks uploads/meta && chown -R bun:bun uploads

USER bun
EXPOSE 5264

# Slim tidak menjamin ada wget/curl, jadi healthcheck pakai Bun bawaan image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5264) + '/robots.txt').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["bun", "server.js"]
