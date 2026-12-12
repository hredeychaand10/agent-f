FROM node:24-slim AS web
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter web build

FROM caddy:2
COPY --from=web /repo/packages/web/dist /srv/web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
