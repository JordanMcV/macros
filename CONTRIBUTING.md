# Contributing

macros is a personal project. Bug reports and small fixes are welcome. For a larger change, open an
issue first, so that we agree on the approach before you write it. Never put diary data, tokens or
your `.env` in an issue or a pull request.

## Layout

| Directory | Content |
|---|---|
| `server/` | The HTTP server: API, MCP, authentication, the assistant, the `macros` CLI. |
| `worker/` | The background process that syncs food data. |
| `shared/` | Code that the server, the worker and the web app share. |
| `web/` | The React web app. |
| `ios/` | The SwiftUI iPhone app and its widgets. See [ios/README.md](ios/README.md). |
| `deploy/` | The compose stack, the Tailscale sidecar config, backup and restore scripts. |
| `docs/` | The setup guide and the runbook. |

## Set up

You need Node 24.22.1 and Docker. `corepack` provides the pinned pnpm.

```sh
corepack enable
corepack pnpm install
```

## Check your change

```sh
corepack pnpm lint         # Biome
corepack pnpm format       # Biome, with fixes
corepack pnpm typecheck
corepack pnpm test
```

The integration tests start Postgres 17 in Docker through Testcontainers. Without Docker,
`corepack pnpm test` skips them. To run them without Docker, use PGlite, a stand-in for Postgres:

```sh
corepack pnpm test:pglite
```

A PGlite run is not a full run: the tests that need real Postgres are skipped. The tests of the
Tailscale sidecar script run containers whenever `docker compose version` succeeds, so they fail if
Docker is installed but not running. Run the tests with Docker before you open a pull request.

The web end-to-end tests use Playwright with a virtual passkey authenticator:

```sh
corepack pnpm --filter @macros/web exec playwright install chromium   # once
corepack pnpm --filter @macros/web e2e
```

## Run it locally

1. Start a database:

   ```sh
   POSTGRES_PASSWORD=dev docker compose -f deploy/compose.dev-postgres.yaml up -d
   ```

2. Copy `.env.example` to `.env`. Set `DATABASE_URL=postgres://macros:dev@localhost:5433/macros`,
   `TRUSTED_PROXY_IP=127.0.0.1`, `PUBLIC_ORIGIN=http://localhost:3001`, `RP_ID=localhost`, a
   `BETTER_AUTH_SECRET` and `TZ`.
3. Migrate, build the web app, and start the server:

   ```sh
   corepack pnpm --filter @macros/server db:migrate
   corepack pnpm --filter @macros/web build
   node --env-file=.env server/src/main.ts
   ```

4. In another terminal, create a user: `node --env-file=.env server/src/cli/admin.ts invite "Sam"`.
   Open the link at `http://localhost:3001`.

The server listens on all interfaces, so use this only on a network you trust.

For work on the web app, `MACROS_API=http://localhost:3001 corepack pnpm --filter @macros/web dev`
starts Vite on port 5173 and proxies the API to the server. The server checks the origin of the
page in each passkey ceremony, so set `PUBLIC_ORIGIN=http://localhost:5173` in `.env` and restart
the server before you register or sign in through Vite.

## Database changes

Migrations are in `server/drizzle/`. Read `server/drizzle/README.md` before you add one. A
migration must be safe to run on a database with data: the `migrate` service runs it on every
deploy.

## Code style

- Biome formats and lints the TypeScript. Run `corepack pnpm format`.
- Keep comments few. Write a comment for a reason that the code cannot show.
- Add a test with each change in behaviour. Security rules, such as who may call a route, need a
  test that fails without the rule.
- Write documentation in short, active sentences.

## Dependencies

Pin exact versions.

## Licence

By contributing, you agree that your contribution is licensed under the [MIT licence](LICENSE).
