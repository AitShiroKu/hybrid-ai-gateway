FROM oven/bun:1.2-alpine AS builder
WORKDIR /app
COPY package.json bun.lock* tsconfig.base.json ./
COPY packages/shared-types ./packages/shared-types
COPY apps/web-dashboard ./apps/web-dashboard
RUN bun install --frozen-lockfile || bun install
RUN bun run --cwd apps/web-dashboard build

FROM nginx:1.27-alpine
COPY apps/web-dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web-dashboard/dist /usr/share/nginx/html
EXPOSE 5173
CMD ["nginx", "-g", "daemon off;"]
