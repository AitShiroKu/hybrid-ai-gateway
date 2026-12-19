FROM oven/bun:1.2-alpine
WORKDIR /app
COPY package.json bun.lock* tsconfig.base.json ./
COPY packages ./packages
COPY apps/workers ./apps/workers
RUN bun install --frozen-lockfile || bun install
CMD ["bun", "run", "apps/workers/src/index.ts"]
