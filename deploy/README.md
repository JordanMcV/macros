# deploy

| File | Purpose |
|---|---|
| `compose.yaml` | The Komodo stack: `postgres`, one-shot `migrate`, `server`, `worker`, and the Tailscale sidecar (option A). |
| `compose.option-b.yaml` | Fallback: the server shares the sidecar's network namespace. Needs a watchdog. |
| `compose.dev-postgres.yaml` | Local development: a standalone Postgres on `127.0.0.1:5433`, needing only `POSTGRES_PASSWORD`. |
| `tailscale/serve.json` | `TS_SERVE_CONFIG` for option A. Funnel on 443 to `server:3001`, tailnet-only 8443 to `server:3000`. |
| `tailscale/serve-option-b.json` | The same for option B, with loopback targets. |

Persistent data lives under `/home/user/data/macros` (`postgres/`, `tailscale/`), outside the
checkout. The Komodo stack Environment provides `POSTGRES_PASSWORD` (hex, from
`openssl rand -hex 32`, because compose puts it into `DATABASE_URL` unencoded), `PUBLIC_ORIGIN`,
`ADMIN_ORIGIN`, `RP_ID`, `BETTER_AUTH_SECRET`, `TS_AUTHKEY`, `ALERT_WEBHOOK_URL`, and `TZ`, and
optionally `CIMD_CLIENT_IDS` and `MCP_LEGACY`.

The tailnet policy changes (tag owner, `funnel` attribute on `tag:macros` only) are in the M0 spike
notes, `spike/deploy/README.md` on branch `spike/m0`.
