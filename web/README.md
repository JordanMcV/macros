# web

The React SPA: sign-in, consent, invite, device link and recovery redemption, and account pages.
It uses Vite, TanStack Router, and TanStack Query. Admin work runs on the host through the `macros`
CLI, not in the browser.

- `corepack pnpm --filter @macros/web dev` starts the dev server. Set `MACROS_API` to a running
  macros server, for example `MACROS_API=http://localhost:3001`, to proxy the API to it.
- `corepack pnpm --filter @macros/web build` writes the static build to `web/dist`.
- `corepack pnpm test` from the repository root runs the tests with the other projects.

`src/api/client.ts` is the only module that calls the server. `src/api/contract.ts` defines the
endpoints that the server does not have yet.

Passkey ceremonies use the browser's WebAuthn JSON helpers (`parseRequestOptionsFromJSON`,
`parseCreationOptionsFromJSON`, `toJSON`). Browsers without them get a message, not a fallback.

## End-to-end tests

`corepack pnpm --filter @macros/web e2e` builds the SPA and runs the Playwright suite in `e2e/`
(plan step 1.12, UI part). `e2e/server.ts` starts the real server on `localhost`,
with Postgres 17 in Testcontainers when Docker runs and PGlite otherwise. Each simulated device has
its own CDP virtual authenticator. Playwright is pinned to 1.63.0, which uses Chromium revision 1243;
run `npx playwright install chromium` once if that revision is not installed.
