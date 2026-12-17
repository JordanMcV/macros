<h1 align="center">macros</h1>

<p align="center">
  A self-hosted food diary for a household.<br>
  A web app, a native iPhone app, and an MCP server for Claude and ChatGPT, private to your Tailscale network.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-blue"></a>
  <a href="https://github.com/JordanMcV/macros/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/JordanMcV/macros/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node 24" src="https://img.shields.io/badge/node-24-339933">
  <img alt="iOS 27" src="https://img.shields.io/badge/iOS-27-black">
</p>

<p align="center">
  <img alt="The diary: kcal left, macros and meals" src="docs/images/ios-diary.png" width="200">
  <img alt="Add food: search with servings" src="docs/images/ios-add-food.png" width="200">
  <img alt="Chat: a food looked up from an official source" src="docs/images/ios-chat.png" width="200">
  <img alt="Reports: a week of energy against the goal" src="docs/images/ios-reports.png" width="200">
</p>

<p align="center">
  <img alt="The web app: a day in the diary" src="docs/images/web-diary.png" width="520">
</p>

## What it does

- **Diary.** Log food by meal, with energy, protein, carbohydrate and fat against a daily goal. Copy a
  meal, save a meal for later, undo a change.
- **Food data.** Search packaged foods from [Open Food Facts](https://world.openfoodfacts.org) for the
  UK and Ireland, generic foods from the CoFID labelling dataset, and foods you create. Scan a
  barcode or a nutrition label.
- **Reports and goals.** See 7, 30 and 90 days against your goals.
- **iPhone app.** A SwiftUI app with Apple Health sync, widgets and Siri.
- **MCP server.** Connect Claude or ChatGPT with OAuth, and log food in a conversation.
- **Chat assistant (optional).** Log food in plain words in the app. The assistant can look up food
  from a restaurant's or brand's own nutrition page.
- **Passkeys only.** No passwords. You invite each person from the host's command line.
- **Private by default.** The stack publishes no port on the host. A Tailscale sidecar serves it on
  your tailnet only, until you choose to open it with Funnel.

## How it works

```mermaid
flowchart LR
  subgraph tailnet[Your tailnet]
    phone[iPhone app]
    browser[Browser]
  end
  ai[Claude or ChatGPT<br>MCP, needs Funnel]

  subgraph host[Docker host]
    sidecar[Tailscale sidecar<br>HTTPS :443]
    server[server<br>web app, API, MCP]
    worker[worker<br>food data sync]
    db[(Postgres 17)]
  end

  off[Open Food Facts]
  llm[OpenRouter<br>optional]

  phone --> sidecar
  browser --> sidecar
  ai -.-> sidecar
  sidecar --> server
  server --> db
  worker --> db
  worker --> off
  server -.-> llm
```

One Docker image runs the server, the worker and the migrations. The server is TypeScript on Node 24
with Hono, Drizzle and Better Auth. The web app is React. The iPhone app is SwiftUI.

## Quick start

You need a Linux host with Docker, and a Tailscale account.

```sh
git clone https://github.com/JordanMcV/macros.git
cd macros
cp .env.example .env && chmod 600 .env    # then fill it in
docker compose --env-file .env -f deploy/compose.yaml up -d --build
docker compose --env-file .env -f deploy/compose.yaml exec server macros invite "Your Name"
```

Open the invite link on a device on your tailnet and create a passkey.

**[docs/setup.md](docs/setup.md) has the full steps**, including the Tailscale preparation that the
commands above assume.

## Documentation

| Document | Content |
|---|---|
| [docs/setup.md](docs/setup.md) | Install macros from a clean host to the first sign-in. |
| [docs/runbook.md](docs/runbook.md) | Manage users, change the exposure, import food data, update. |
| [docs/restore-test.md](docs/restore-test.md) | Back up, test a backup, and restore. |
| [docs/health-shortcut.md](docs/health-shortcut.md) | Send diary totals to Apple Health without the iPhone app. |
| [ios/README.md](ios/README.md) | Build the iPhone app and install it on your iPhone. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Set up a development environment and run the tests. |
| [SECURITY.md](SECURITY.md) | The security model, and how to report a vulnerability. |

## Where your data goes

macros keeps the diary in your Postgres database. It contacts other services only as follows:

| Service | When | What is sent |
|---|---|---|
| Tailscale | Always | Network traffic, encrypted. Tailscale gets the HTTPS certificate, so the host name `macros.<your tailnet>.ts.net` appears in the public certificate transparency logs. |
| Open Food Facts, and Hugging Face, which hosts its data export | When you set `OFF_USER_AGENT_CONTACT` | Barcodes that are not in the local data, and the contact you chose. The worker also downloads the public data export and the daily changes. |
| OpenRouter and the model provider it selects | When you set `OPENROUTER_API_KEY` | The chat conversation, the diary data that the assistant reads to answer (any day, not only today), your time zone, and nutrition label photos. If you set `ASSISTANT_BASE_URL`, that server gets all of this, and the API key. |
| Web search and the pages the assistant reads | When the assistant is on, unless `ASSISTANT_WEB=off` | The search words that the model writes, and the page requests. |
| Claude or ChatGPT | When a user connects one through MCP | Everything that the client reads with the user's grant: diary entries, notes, weight and activity. When a client starts to connect, the server also fetches that client's metadata document from its vendor. |
| Your alert webhook | When you set `ALERT_WEBHOOK_URL` | Food data sync alerts. |

Without the optional settings, the server contacts Tailscale. It also fetches the public client
metadata of Claude or ChatGPT when a request to connect names one of them, before anyone signs in.

The iPhone app can sync with Apple Health, if the user turns that on. It writes food and water to
Health on the iPhone, and it uploads weight, steps and active and resting energy from Health to
your server.

## Food data and licences

The repository does not include the food datasets. You load them after you install macros:

- **Open Food Facts** is licensed under the [Open Database License](https://opendatacommons.org/licenses/odbl/1-0/).
  The worker downloads it.
- **The CoFID labelling dataset 2021** (Quadram Institute Bioscience) is licensed under
  [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/), which does not allow
  commercial use. You download it yourself and import it. This step is optional.

The MIT licence of this repository covers the code only. If you share a database that contains this
data, the data licences apply to you. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Nutrition values come from these sources, from product labels and from what users type. They can be
wrong. macros is not a medical device and gives no dietary advice.

## Status

macros is a personal project that runs one household. It is tested on a Raspberry Pi 5 (arm64) with
Docker, and on an iPhone with iOS 27. The image builds for amd64 in CI. Expect changes without
notice, and read the commit log before you update.

## Development

```sh
corepack enable
corepack pnpm install
corepack pnpm lint && corepack pnpm typecheck && corepack pnpm test
```

The integration tests use Postgres 17 in Docker. Without Docker they are skipped.
[CONTRIBUTING.md](CONTRIBUTING.md) has the details.

## Licence

[MIT](LICENSE). Third-party data, fonts and tools keep their own licences:
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
