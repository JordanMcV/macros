# web

The React SPA: sign-in, consent, invite, device link and recovery redemption, account, and admin
pages. It uses Vite, TanStack Router, and TanStack Query.

- `corepack pnpm --filter @macros/web dev` starts the dev server. Set `MACROS_API` to a running
  macros server, for example `MACROS_API=http://localhost:3001`, to proxy the API to it.
- `corepack pnpm --filter @macros/web build` writes the static build to `web/dist`.
- `corepack pnpm test` from the repository root runs the tests with the other projects.

`src/api/client.ts` is the only module that calls the server. `src/api/contract.ts` defines the
endpoints that the server does not have yet.

Passkey ceremonies use the browser's WebAuthn JSON helpers (`parseRequestOptionsFromJSON`,
`parseCreationOptionsFromJSON`, `toJSON`). Browsers without them get a message, not a fallback.
