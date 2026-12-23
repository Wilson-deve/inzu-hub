# syntax=docker/dockerfile:1.7

# ==============================================================================
# Stage 1: deps — Install dependencies on Alpine (musl) with pnpm caching
# ==============================================================================
FROM node:22-alpine AS deps

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml ./

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile


# ==============================================================================
# Stage 2: build — Generate TSOA routes/spec, compile TypeScript, prune devDeps
# ==============================================================================
FROM deps AS build

COPY tsconfig.json tsoa.json ./
COPY src ./src
COPY scripts ./scripts
COPY drizzle ./drizzle

RUN pnpm tsoa:gen && pnpm build

RUN mkdir -p dist/modules/notifications/templates && \
    cp -r src/modules/notifications/templates/*.hbs dist/modules/notifications/templates/

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm prune --prod --ignore-scripts

RUN find node_modules -type f \( -name "*.map" -o -name "*.d.ts" -o -name "*.md" \) -delete && \
    rm -rf node_modules/.pnpm/*/node_modules/argon2/prebuilds/darwin-* \
           node_modules/.pnpm/*/node_modules/argon2/prebuilds/win32-*


# ==============================================================================
# Stage 3: runtime — Minimal non-root Alpine image (< 250 MB)
# ==============================================================================
FROM node:22-alpine AS runtime

RUN apk upgrade --no-cache

ENV NODE_ENV=production
ENV PORT=3000

WORKDIR /app

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/drizzle ./drizzle

USER node

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/server.js"]
