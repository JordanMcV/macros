# deploy

| File | Purpose |
|---|---|
| `compose.yaml` | The Komodo stack: `postgres`, one-shot `migrate`, `server`, `worker`, one-shot `exposure-check`, and the Tailscale sidecar (option A). |
| `compose.option-b.yaml` | Fallback: the server shares the sidecar's network namespace. Needs a watchdog. |
| `compose.dev-postgres.yaml` | Local development: a standalone Postgres on `127.0.0.1:5433`, needing only `POSTGRES_PASSWORD`. |
| `tailscale/serve-tailnet.json` | The default `TS_SERVE_CONFIG` for option A. Serve on 443 to `server:3001` and on 8443 to `server:3000`, tailnet only. It has no `AllowFunnel` key. |
| `tailscale/serve-funnel.json` | The same, plus Funnel on 443. Used only when `MACROS_EXPOSURE=funnel`. |
| `tailscale/option-b-tailnet.json`, `tailscale/option-b-funnel.json` | The same pair for option B, with loopback targets. |
| `tailscale/start-sidecar.sh` | The sidecar's entrypoint. On every start it checks `MACROS_EXPOSURE`, sets `TS_SERVE_CONFIG`, and runs `containerboot`. `exposure-check` runs the same checks once per deploy. |

Persistent data lives under `/home/user/data/macros` (`postgres/`, `tailscale/`), outside the
checkout. The Komodo stack Environment provides `POSTGRES_PASSWORD` (hex, from
`openssl rand -hex 32`, because compose puts it into `DATABASE_URL` unencoded), `PUBLIC_ORIGIN`,
`ADMIN_ORIGIN`, `RP_ID`, `BETTER_AUTH_SECRET`, `TS_AUTHKEY`, and `TZ`, and optionally
`ALERT_WEBHOOK_URL`, `CIMD_CLIENT_IDS`, `MCP_LEGACY` and `ADMIN_ENABLED`. Without
`ALERT_WEBHOOK_URL`, the worker writes sync alerts to its log only. Without `ADMIN_ENABLED=true`,
the server does not mount the admin API, so the web admin pages are off. The `macros` CLI in the
server container does the same actions (docs/runbook.md, "Manage users").

## Exposure

`MACROS_EXPOSURE` in the Komodo stack Environment selects the Serve config:

| Value | Config | Reach |
|---|---|---|
| unset, empty, or `tailnet` | `serve-tailnet.json` | Tailnet only: 443 (public listener) and 8443 (admin listener). |
| `funnel` | `serve-funnel.json` | 443 also on the internet through Funnel. 8443 stays tailnet only. |
| anything else | none | `exposure-check` fails and the deploy fails. The sidecar refuses to start as well, also after `up --no-deps` or a restart. |

The two configs differ only in the `AllowFunnel` key, so the switch changes nothing else. Funnel
also needs the `funnel` node attribute for `tag:macros` in the tailnet policy. Do not add the
attribute or set `funnel` before the user approves phase P4 (docs/runbook.md, "Exposure phases").
