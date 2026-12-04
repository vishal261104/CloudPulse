# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages/domain/package.json packages/domain/tsconfig.json ./packages/domain/
COPY packages/telemetry/package.json packages/telemetry/tsconfig.json ./packages/telemetry/
COPY packages/azure-adapters/package.json packages/azure-adapters/tsconfig.json ./packages/azure-adapters/
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/

RUN npm ci --workspace=@cloudpulse/domain --workspace=@cloudpulse/telemetry --workspace=@cloudpulse/azure-adapters --workspace=@cloudpulse/api --include-workspace-root

COPY packages/domain/src ./packages/domain/src
COPY packages/telemetry/src ./packages/telemetry/src
COPY packages/azure-adapters/src ./packages/azure-adapters/src
COPY apps/api/src ./apps/api/src

RUN npx tsc -b packages/domain packages/telemetry packages/azure-adapters apps/api

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/domain/package.json ./packages/domain/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/azure-adapters/package.json ./packages/azure-adapters/
COPY apps/api/package.json ./apps/api/

RUN npm ci --omit=dev --workspace=@cloudpulse/domain --workspace=@cloudpulse/telemetry --workspace=@cloudpulse/azure-adapters --workspace=@cloudpulse/api --include-workspace-root && npm cache clean --force

COPY --from=builder /app/packages/domain/dist ./packages/domain/dist
COPY --from=builder /app/packages/telemetry/dist ./packages/telemetry/dist
COPY --from=builder /app/packages/azure-adapters/dist ./packages/azure-adapters/dist
COPY --from=builder /app/apps/api/dist ./apps/api/dist

RUN addgroup -S cloudpulse && adduser -S cloudpulse -G cloudpulse && mkdir -p /app/.local-data && chown -R cloudpulse:cloudpulse /app
USER cloudpulse

EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.API_PORT || 4000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "apps/api/dist/server.js"]
