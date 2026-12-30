# ---- Builder Stage ----
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS builder

WORKDIR /app

# Copy package manifests first for layer caching
COPY package.json package-lock.json* ./
COPY client/package.json ./client/
COPY server/package.json ./server/

# Deterministic install from lockfile, scoped to the web workspaces:
# the Electron desktop deps (binary download incl. under QEMU) are never
# needed to build the web image.
RUN npm ci --workspace=@siren/client --workspace=@siren/server

# Copy source code (desktop-only dirs excluded via .dockerignore)
COPY client/ ./client/
COPY server/ ./server/

# Subpath base (e.g. /siren) for reverse-proxy setups. Baked into the client
# build as VITE_BASE_PATH and read at runtime as BASE_PATH — keep them in sync.
ARG BASE_PATH=/
# Build the frontend (Vite)
RUN VITE_BASE_PATH=$BASE_PATH npm run build --workspace=@siren/client

# Compile the backend TypeScript (emits server/dist/index.js)
RUN npm run build --workspace=@siren/server

# ---- Runner Stage ----
FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0
ENV SIREN_DATA_DIR=/data
# NOTE: SIREN_TOKEN is Electron-only — never set it here. Docker relies on the
# session cookie; setting SIREN_TOKEN would 403 every browser /api call.

# Copy manifests + lockfile, then install ONLY production deps.
# Manifests first so source changes don't invalidate the npm layer.
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/package-lock.json ./package-lock.json
COPY --from=builder /app/server/package.json ./server/package.json
RUN npm ci --omit=dev --workspace=@siren/server

# Must match the BASE_PATH build arg above. Override at run time only if the
# client was built with the same value (VITE_BASE_PATH). Declared after the
# install so changing it doesn't bust the npm layer cache.
ARG BASE_PATH=/
ENV BASE_PATH=${BASE_PATH}

# Copy compiled backend
COPY --from=builder /app/server/dist ./dist

# Copy built frontend static files
COPY --from=builder /app/client/dist ./client/dist

# Create non-root user and writable data dir for file-backed sessions
RUN addgroup -S siren && adduser -S siren -G siren && mkdir -p /data && chown siren:siren /data
USER siren

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const p=process.env.PORT||8080;const b=(process.env.BASE_PATH||'/').replace(/\/+$/,'');fetch('http://localhost:'+p+b+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
