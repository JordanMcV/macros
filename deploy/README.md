# deploy

[docs/setup.md](../docs/setup.md) has the installation steps. This file describes what is here.

| File | Purpose |
|---|---|
| `compose.yaml` | The stack: `postgres`, one-shot `migrate`, `server`, `worker`, one-shot `exposure-check`, and the Tailscale sidecar. |
| `compose.dev-postgres.yaml` | Local development: a standalone Postgres on `127.0.0.1:5433`, needing only `POSTGRES_PASSWORD`. |
| `compose.restore-test.yaml` | The isolated project that `restore-test.sh` restores a dump into. |
| `tailscale/serve-tailnet.json` | The default Serve config. Serve on 443 to `server:3001`, tailnet only. It has no `AllowFunnel` key. |
| `tailscale/serve-funnel.json` | The same, plus Funnel on 443. Used only when `MACROS_EXPOSURE=funnel`. |
| `tailscale/start-sidecar.sh` | The sidecar's entrypoint. On every start it checks `MACROS_EXPOSURE`, sets `TS_SERVE_CONFIG`, and runs `containerboot`. `exposure-check` runs the same checks once per deploy. |
| `backup.sh` | Backs up the database and the Tailscale node state into a target directory. |
| `restore-test.sh`, `restore/` | The restore test, its checks, and the SQL that revokes restored sessions and grants. |

## Layout

- The sidecar is the only container with a route out to the tailnet. It proxies port 443 to
  `http://server:3001` over the internal `edge` network, where it has the fixed address
  `10.213.7.2`. The server trusts `X-Forwarded-For` from that address only (`TRUSTED_PROXY_IP`).
- The sidecar cannot reach Postgres: it is not on the default network.
- No service publishes a port on the host.
- Persistent data lives under `MACROS_DATA_DIR` on the host, in `postgres/` and `tailscale/`,
  outside the checkout. Compose refuses to start without the setting.
- `.env.example` in the repository root lists every setting.

## Exposure

`MACROS_EXPOSURE` selects the Serve config:

| Value | Config | Reach |
|---|---|---|
| unset, empty, or `tailnet` | `serve-tailnet.json` | Tailnet only: 443. |
| `funnel` | `serve-funnel.json` | 443 also on the internet through Funnel. |
| anything else | none | `exposure-check` fails and the deploy fails. The sidecar refuses to start as well, also after `up --no-deps` or a restart. |

The two configs differ only in the `AllowFunnel` key, so the switch changes nothing else. Funnel
also needs the `funnel` node attribute for `tag:macros` in the tailnet policy.
[docs/runbook.md](../docs/runbook.md), "Exposure", has the steps and the order to do them in.
