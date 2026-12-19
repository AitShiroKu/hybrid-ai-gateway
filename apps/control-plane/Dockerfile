FROM oven/bun:1.2-alpine
WORKDIR /app
COPY package.json bun.lock* tsconfig.base.json ./
COPY packages ./packages
COPY apps/control-plane ./apps/control-plane
RUN bun install --frozen-lockfile || bun install
EXPOSE 3001
CMD ["bun", "run", "apps/control-plane/src/index.ts"]
