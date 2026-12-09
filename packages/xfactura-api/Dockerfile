FROM oven/bun:1.4.2 AS manifests
WORKDIR /manifests
RUN --mount=type=bind,target=/ctx \
  bun -e 'import{cpSync,mkdirSync,readFileSync}from"node:fs";import{dirname}from"node:path";const pkg=JSON.parse(readFileSync("/ctx/package.json","utf8"));const spaces=Array.isArray(pkg.workspaces)?pkg.workspaces:pkg.workspaces.packages;const files=["package.json","bun.lock",...spaces.flatMap(w=>Array.from(new Bun.Glob(`${w}/package.json`).scanSync("/ctx")))];for(const f of files){mkdirSync(dirname(f),{recursive:true});cpSync(`/ctx/${f}`,f);}'

FROM oven/bun:1.4.2
WORKDIR /app
COPY --from=manifests /manifests/ ./
RUN bun install --frozen-lockfile
COPY packages/xfactura-core packages/xfactura-core
COPY packages/xfactura-api packages/xfactura-api
COPY tsconfig.json LICENSE ./
RUN mkdir -p .accounting && chown -R bun:bun .accounting
USER bun
ENV NODE_ENV=production
EXPOSE 8089
CMD ["bun", "packages/xfactura-api/source/index.ts"]
