# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages/domain/package.json packages/domain/tsconfig.json ./packages/domain/
COPY packages/telemetry/package.json packages/telemetry/tsconfig.json ./packages/telemetry/
COPY packages/processors/package.json packages/processors/tsconfig.json ./packages/processors/
COPY packages/azure-adapters/package.json packages/azure-adapters/tsconfig.json ./packages/azure-adapters/
COPY apps/worker/package.json apps/worker/tsconfig.json ./apps/worker/

RUN npm ci --workspace=@cloudpulse/domain --workspace=@cloudpulse/telemetry --workspace=@cloudpulse/processors --workspace=@cloudpulse/azure-adapters --workspace=@cloudpulse/worker --include-workspace-root

COPY packages/domain/src ./packages/domain/src
COPY packages/telemetry/src ./packages/telemetry/src
COPY packages/processors/src ./packages/processors/src
COPY packages/azure-adapters/src ./packages/azure-adapters/src
COPY apps/worker/src ./apps/worker/src
COPY apps/worker/host.json ./apps/worker/host.json

RUN npx tsc -b packages/domain packages/telemetry packages/processors packages/azure-adapters apps/worker

# Stage 1: Local Docker Compose runner (QUEUE_PROVIDER=local)
FROM node:22-alpine AS local-runner
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/domain/package.json ./packages/domain/
COPY packages/telemetry/package.json ./packages/telemetry/
COPY packages/processors/package.json ./packages/processors/
COPY packages/azure-adapters/package.json ./packages/azure-adapters/
COPY apps/worker/package.json ./apps/worker/

RUN npm ci --omit=dev --workspace=@cloudpulse/domain --workspace=@cloudpulse/telemetry --workspace=@cloudpulse/processors --workspace=@cloudpulse/azure-adapters --workspace=@cloudpulse/worker --include-workspace-root && npm cache clean --force

COPY --from=builder /app/packages/domain/dist ./packages/domain/dist
COPY --from=builder /app/packages/telemetry/dist ./packages/telemetry/dist
COPY --from=builder /app/packages/processors/dist ./packages/processors/dist
COPY --from=builder /app/packages/azure-adapters/dist ./packages/azure-adapters/dist
COPY --from=builder /app/apps/worker/dist ./apps/worker/dist

RUN addgroup -S cloudpulse && adduser -S cloudpulse -G cloudpulse && mkdir -p /app/.local-data && chown -R cloudpulse:cloudpulse /app
USER cloudpulse

CMD ["node", "apps/worker/dist/localDevRunner.js"]

# Stage 2: Azure Functions v4 Node 22 runtime image (production Azure Functions deployment)
FROM mcr.microsoft.com/azure-functions/node:4-node22 AS azure-functions
ENV AzureWebJobsScriptRoot=/home/site/wwwroot \
    AzureFunctionsJobHost__Logging__Console__IsEnabled=true
WORKDIR /home/site/wwwroot

COPY --from=local-runner /app/node_modules ./node_modules
COPY --from=local-runner /app/packages ./packages
COPY --from=local-runner /app/apps/worker/dist ./apps/worker/dist
COPY --from=local-runner /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder /app/apps/worker/host.json ./host.json
COPY --from=builder /app/apps/worker/src/profiles ./profiles
COPY package.json ./
