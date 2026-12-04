# syntax=docker/dockerfile:1
FROM node:22-alpine AS builder
WORKDIR /app

ARG VITE_API_BASE_URL=/api/v1
ARG VITE_REALTIME_PROVIDER=local
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ENV VITE_REALTIME_PROVIDER=$VITE_REALTIME_PROVIDER

COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/

RUN npm ci --workspace=@cloudpulse/web --include-workspace-root

COPY apps/web/index.html apps/web/vite.config.ts ./apps/web/
COPY apps/web/public ./apps/web/public
COPY apps/web/src ./apps/web/src

RUN npm run build --workspace=@cloudpulse/web

FROM nginx:1.27-alpine AS runner
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html

EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
