FROM node:22-bookworm-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo

FROM base AS prune
COPY . .
RUN corepack pnpm dlx turbo@2.11.8 prune @pullo/fleet --docker

FROM base AS deps
COPY --from=prune /repo/out/json/ .
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  corepack pnpm install --frozen-lockfile --prod

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /repo
COPY --from=deps /repo/ .
COPY --from=prune /repo/out/full/ .
WORKDIR /repo/apps/fleet
USER node
CMD ["node", "src/main.ts"]
