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

FROM node:24.22.1-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app /app
COPY shared/src shared/src
COPY server/src server/src
COPY server/drizzle server/drizzle
COPY worker/src worker/src
COPY bin/macros /usr/local/bin/macros
USER node
EXPOSE 3000 3001
ENTRYPOINT ["macros"]
CMD ["server"]
