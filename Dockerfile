# Built on host (linux/arm64). compose sets the platform; the file itself stays portable.
FROM node:24.22.1-alpine AS deps
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/
COPY worker/package.json worker/
COPY shared/package.json shared/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile --prod

# The web shell (plan step 1.11). Until web/ has a build script on this branch, the stage leaves an
# empty dist and the server answers 503 web_not_built for its pages.
FROM node:24.22.1-alpine AS web
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
# The workspace tsconfigs extend tsconfig.base.json, and Vite resolves that chain when it builds.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY server/package.json server/
COPY worker/package.json worker/
COPY shared/ shared/
COPY web/ web/
RUN pnpm install --frozen-lockfile --filter @macros/web... \
  && pnpm --filter @macros/web run --if-present build \
  && mkdir -p web/dist

FROM node:24.22.1-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app /app
COPY shared/src shared/src
COPY server/src server/src
COPY server/drizzle server/drizzle
COPY worker/src worker/src
COPY --from=web /app/web/dist web/dist
COPY bin/macros /usr/local/bin/macros
USER node
EXPOSE 3000 3001
ENTRYPOINT ["macros"]
CMD ["server"]
