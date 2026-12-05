# syntax=docker/dockerfile:1.7
FROM node:26.13.1-bookworm-slim AS base

ENV PNPM_HOME=/pnpm
ENV PNPM_STORE_DIR=/pnpm/store
ENV PATH=$PNPM_HOME:$PATH
RUN npm install --global pnpm@12.18.0
WORKDIR /app

FROM base AS deps

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
RUN --mount=type=cache,id=searchhub-pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile

FROM deps AS web-build

COPY apps/web ./apps/web
RUN pnpm --filter @searchhub/web build

FROM base AS runtime

ENV NODE_ENV=production

COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=deps --chown=node:node /app/apps/server/package.json ./apps/server/package.json
COPY --from=deps --chown=node:node /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=web-build --chown=node:node /app/apps/web/dist ./apps/web/dist
COPY --chown=node:node apps/server/tsconfig.json ./apps/server/tsconfig.json
COPY --chown=node:node apps/server/src ./apps/server/src
COPY --chown=node:node scripts ./scripts

RUN mkdir -p /app/data /app/logs /app/backups && chown -R node:node /app/data /app/logs /app/backups
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:8080/health/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["./node_modules/.bin/tsx", "apps/server/src/index.ts"]
