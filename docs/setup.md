# Set up macros

This guide takes you from a clean host to the first sign-in.

## 1. What you need

- A Linux host that stays on, with Docker Engine, Docker Compose v2, `git`, `openssl` and `curl`. A
  Raspberry Pi 5 is enough. The image builds on arm64 and amd64.
- A user on that host who may run `docker` and `sudo`.
- A [Tailscale](https://tailscale.com) account. The free plan is enough. You must be able to edit
  the tailnet policy.
- A phone or a computer on the same tailnet, with a current browser that supports passkeys.
- A few GB of free disk space. The Open Food Facts data (step 8) needs 26 GiB more while it loads.

The host itself does not need Tailscale installed. The stack brings its own Tailscale node, named
`macros`.

## 2. Prepare the tailnet

Do these steps in the [Tailscale admin console](https://login.tailscale.com/admin).

1. **Turn on MagicDNS and HTTPS certificates.** Open the DNS page. Turn on MagicDNS, then turn on
   HTTPS Certificates. Write down your tailnet DNS name from the same page, for example
   `tail1234.ts.net`.
2. **Check that the name `macros` is free.** Open the Machines page. If a machine is named
   `macros`, rename or remove it. Tailscale would name the new node `macros-1`, and the address
   would not match your settings.
3. **Create the tag.** Open the Access Controls page and add the tag owner to the policy file. If
   the file already has a `tagOwners` section, add the line to it:

   ```json
   "tagOwners": {
     "tag:macros": ["autogroup:admin"]
   }
   ```

   If your policy does not allow all traffic, also allow your users to reach `tag:macros` on TCP
   port 443.
4. **Create an auth key.** Open Settings, Keys, and generate an auth key. Turn on "Tags" and select
   `tag:macros`. Leave "Ephemeral" off. Leave "Reusable" off. Copy the key (`tskey-auth-...`).

Do not give `tag:macros` the `funnel` node attribute now. Check that no other `nodeAttrs` rule in
your policy gives it to this node, for example a rule for all members or all devices. Without the
attribute, macros cannot be reached from the internet, whatever the stack's settings say.

Your address is `https://macros.<tailnet DNS name>`, for example
`https://macros.tail1234.ts.net`.

## 3. Get the code

```sh
git clone https://github.com/JordanMcV/macros.git
cd macros
```

## 4. Configure

1. Create the data directory. It holds the database and the identity of the Tailscale node:

   ```sh
   sudo mkdir -p /srv/macros
   ```

2. Create the settings file:

   ```sh
   cp .env.example .env
   chmod 600 .env
   ```

3. Set these values in `.env`:

   | Setting | Value |
   |---|---|
   | `MACROS_DATA_DIR` | `/srv/macros` |
   | `POSTGRES_PASSWORD` | The output of `openssl rand -hex 32` |
   | `PUBLIC_ORIGIN` | Your address, for example `https://macros.tail1234.ts.net` |
   | `RP_ID` | The host name of the address, for example `macros.tail1234.ts.net` |
   | `BETTER_AUTH_SECRET` | The output of `openssl rand -base64 32` |
   | `TZ` | Your time zone, for example `Europe/Dublin` |
   | `TS_AUTHKEY` | The auth key from step 2 |

   Leave `MACROS_EXPOSURE=tailnet`. Leave the other settings as they are for now.

`RP_ID` is permanent. Every passkey is bound to it, so a later change of the host name or the
tailnet name makes every passkey useless. Keep a copy of `BETTER_AUTH_SECRET` with your backups: a
restored database needs the same secret.

## 5. Start the stack

The commands in this guide use this shell function. Define it in each new shell, and run it from
the repository directory:

```sh
mc() { docker compose --env-file .env -f deploy/compose.yaml "$@"; }
```

Build the image and start the stack. The first build takes some minutes:

```sh
mc up -d --build
mc ps -a
```

`postgres`, `server`, `worker` and `tailscale` must be running. `migrate` and `exposure-check` must
have exited with code 0. If a service is missing, read its log, for example `mc logs server`.

When the node has joined the tailnet, remove the key: set `TS_AUTHKEY=` in `.env`. The node keeps
its identity in `/srv/macros/tailscale`, and the next `mc up -d` starts the sidecar without the
key.

## 6. Check the exposure

```sh
mc exec tailscale tailscale status
mc exec tailscale tailscale serve status --json
mc exec tailscale tailscale funnel status
```

- `tailscale status` shows the node as `macros`. If it shows `macros-1`, an older machine holds the
  name. Do this only on a new installation, which has no passkeys yet: run `mc down`, remove both
  machines in the admin console, delete `/srv/macros/tailscale`, set `TS_AUTHKEY` to a new key, and
  start again.
- The serve status has no `AllowFunnel` key.
- The funnel status shows no Funnel.

From a device on your tailnet:

```sh
curl https://macros.tail1234.ts.net/healthz
```

The answer is `{"status":"ok"}`. The first request is slow, because Tailscale gets the certificate
then.

## 7. Create the first user

macros has no sign-up page and no admin page. You create each user from the host:

```sh
mc exec server macros invite "Sam"
```

The command prints an invite link that works once, for 7 days. Open it on a device on your tailnet,
create a passkey, and sign in. Send each other person their own link.

`mc exec server macros user list` shows the users. [runbook.md](runbook.md) has the other commands,
including the recovery link for a person who lost their passkey.

## 8. Add food data (optional)

Without food data, each user creates their own foods, or scans labels if the assistant is on.

### Open Food Facts

Open Food Facts asks every client to name a contact.

1. Set `OFF_USER_AGENT_CONTACT` in `.env`, for example to an email address you choose.
2. Apply the setting, and queue the first load:

   ```sh
   mc up -d
   mc exec worker macros reseed off
   mc exec worker macros sync status
   ```

The worker downloads the data export (8 GB in October 2026), keeps the products sold in the UK and
Ireland, and then follows the daily changes. The load needs 26 GiB of free space in the worker's
temporary directory, and it takes a long time on a small host.

### CoFID generic foods

The CoFID labelling dataset has about 2,900 generic foods, such as "Oats, rolled". Its licence,
CC BY-NC-SA 4.0, does not allow commercial use. [runbook.md](runbook.md), "Import the CoFID
labelling dataset", has the steps.

## 9. Turn on the chat assistant (optional)

The assistant sends the chat conversation, the diary data that it reads to answer (any day, not
only today), your time zone, and label photos to [OpenRouter](https://openrouter.ai) and to the
model provider it selects. It can also search the web. Read their terms first.

1. Create an OpenRouter API key, and set a spending limit on it at OpenRouter.
2. Set `OPENROUTER_API_KEY` in `.env`, then run `mc up -d`.

`.env.example` lists the other assistant settings: the models, the web lookup switch and the
lookup spending limits.

Without the key, the Chat tab of the iPhone app shows "Chat is off" and its message field is
disabled. "Scan a label" in Add food is disabled too. The barcode scanner and all other screens
work. After you set the key, bring the app to the foreground again; the chat turns on.

## 10. Install the iPhone app (optional)

The app is not in the App Store. You build it with Xcode and install it on your own iPhone.
[ios/README.md](../ios/README.md) has the steps. The iPhone needs Tailscale on, unless you open
macros with Funnel.

## 11. Connect Claude or ChatGPT (optional)

macros is an MCP server at `https://<your address>/mcp`. Claude and ChatGPT connect to it from the
internet, so this needs Funnel: see [runbook.md](runbook.md), "Exposure". An MCP client that runs
on a device on your tailnet needs no Funnel.

In Claude or ChatGPT, add a custom connector with that URL. The client opens macros in your
browser. Sign in with your passkey and approve the connection.

## 12. Back up

Three things must survive a loss of the host: the database, `/srv/macros/tailscale`, and
`BETTER_AUTH_SECRET` from `.env`. Without the second one the node can get a new host name, which
breaks every passkey.

```sh
MACROS_DATA_DIR=/srv/macros deploy/backup.sh /mnt/backup/macros
```

The script copies the first two. Keep the secret yourself. Run the script every night from cron,
with a target directory on another machine. All three are secrets.
[restore-test.md](restore-test.md) describes what the script needs, the restore test and a real
restore.

## 13. Update

```sh
git pull --ff-only
mc up -d --build
mc ps -a
```

The `migrate` service updates the database before the new server starts. A failed migration stops
the deploy. Take a backup before you update.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `set MACROS_DATA_DIR`, or another `set ...` message | A required setting is empty in `.env`. |
| The server exits at once | A setting is not valid. `mc logs server` names it. `RP_ID` must equal the host of `PUBLIC_ORIGIN`. |
| The `tailscale` service exits, and its log says `no TS_AUTHKEY and no node state` | The node has no identity and `TS_AUTHKEY` is empty. Set a new key and run `mc up -d`. |
| The log says the tag is not permitted | The auth key has no `tag:macros`, or the policy has no tag owner for it (step 2). |
| The node is named `macros-1` | An older machine holds the name. See step 6. |
| The browser cannot reach the address | The device is not on the tailnet, or HTTPS certificates are off (step 2). |
| The passkey prompt fails after sign-in worked before | The host name changed. `RP_ID` must stay the same for the life of the installation. |
| `docker compose` fails on the network | The subnet `10.213.7.0/28` is in use on the host. In `deploy/compose.yaml`, change the addresses of the `edge` network, the sidecar's `ipv4_address` and `TRUSTED_PROXY_IP` together. |
| `macros reseed off` refuses to start | `OFF_USER_AGENT_CONTACT` is empty. |
| The seed fails in `macros sync status` | The worker has less than 26 GiB free, or a check of the download failed. The status names the reason. |
| The Chat tab shows "Chat is off", or "Scan a label" is disabled | `OPENROUTER_API_KEY` is empty. Set it (step 9), then bring the app to the foreground again. |
