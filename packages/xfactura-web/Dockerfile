FROM oven/bun:1.4.2 AS manifests
WORKDIR /manifests
RUN --mount=type=bind,target=/ctx \
  bun -e 'import{cpSync,mkdirSync,readFileSync}from"node:fs";import{dirname}from"node:path";const pkg=JSON.parse(readFileSync("/ctx/package.json","utf8"));const spaces=Array.isArray(pkg.workspaces)?pkg.workspaces:pkg.workspaces.packages;const files=["package.json","bun.lock",...spaces.flatMap(w=>Array.from(new Bun.Glob(`${w}/package.json`).scanSync("/ctx")))];for(const f of files){mkdirSync(dirname(f),{recursive:true});cpSync(`/ctx/${f}`,f);}'

FROM node:24-bookworm-slim AS builder
COPY --from=manifests /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY --from=manifests /manifests/ ./
RUN bun install --frozen-lockfile
COPY packages/xfactura-core packages/xfactura-core
COPY packages/xfactura-api packages/xfactura-api
COPY packages/xfactura-web packages/xfactura-web
COPY tsconfig.json LICENSE ./
ARG ACCOUNTING_API_URL=http://api:8089
ENV ACCOUNTING_API_URL=$ACCOUNTING_API_URL
ENV NEXT_TELEMETRY_DISABLED=1
RUN bun run --cwd packages/xfactura-web build

FROM node:24-bookworm-slim AS runner
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app
# Include the built app, public assets and the workspace packages it transpiles.
COPY --from=builder --chown=node:node /app /app
USER node
WORKDIR /app/packages/xfactura-web
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start"]
