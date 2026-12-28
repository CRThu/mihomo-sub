FROM oven/bun:1-alpine AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY tsconfig*.json vite.config.ts ./
COPY src ./src
RUN bun run build:web

FROM oven/bun:1-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    STATIC_DIR=/app/dist/web

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY src/shared ./src/shared
COPY src/server ./src/server
COPY --from=builder /app/dist/web ./dist/web

RUN mkdir -p /data && chown -R bun:bun /data && chmod 700 /data
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:8787/api/health'); if (!r.ok) process.exit(1);"

USER bun
CMD ["bun", "src/server/index.ts"]
