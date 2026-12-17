# Runbook

Tasks for a running installation. [setup.md](setup.md) covers the first installation.

The commands use the `mc` function from setup.md, step 5. Define it in each new shell, and run it
from the repository directory:

```sh
mc() { docker compose --env-file .env -f deploy/compose.yaml "$@"; }
```

## Manage users

macros has no admin web pages, no admin API, and no admin listener. Do every admin action with the
`macros` command in the server container. Shell access to the host is the authority for these
commands, so they need no sign-in. The audit log records each change with no actor and
`via: "host"`.

Each line is a separate command. Use the one you need:

```sh
mc exec server macros user list
mc exec server macros invite "Display Name"
mc exec server macros user disable "Display Name"
mc exec server macros user enable "Display Name"
mc exec server macros recovery-link "Display Name"
```

- `user list` prints the user id, the role, `active` or `disabled`, and the display name of each
  user.
- `invite` prints a single-use invite link and its expiry time. The link works for 7 days. Send it
  to the new user directly. The user exists only after they open the link and create a passkey. On a new installation, use `invite` to create the first user too.
- `user disable` ends the user's sessions, disconnects their apps, and refuses their sign-in.
- `user enable` lets the user sign in again. The user must reconnect their apps.
- `recovery-link` prints a recovery link that works for 10 minutes. It removes the user's passkeys
  when the user redeems it.

Name the user by user id, or by display name in any case. If the name matches no user or several
users, the command lists the matches, changes nothing, and exits with code 1. Then use the user
id. A usage error exits with code 64.

The links are secrets until they are used. Clear the terminal after you send one.

## Exposure

`MACROS_EXPOSURE` in `.env` controls the Tailscale sidecar:

| Value | Config | Reach |
|---|---|---|
| unset, empty, or `tailnet` | `deploy/tailscale/serve-tailnet.json` | Your tailnet only, on port 443. |
| `funnel` | `deploy/tailscale/serve-funnel.json` | Port 443 also on the internet, through Tailscale Funnel. |
| anything else | none | `exposure-check` fails and the deploy fails. The sidecar refuses to start as well. |

The two configs differ only in the `AllowFunnel` key. Funnel also needs the `funnel` node attribute
for `tag:macros` in the tailnet policy. Both must be set before macros is public.

With Funnel on, anyone on the internet can reach the whole HTTP service: the sign-in page, the API,
the OAuth endpoints and `/mcp`. Passkeys, tokens, single-use links and rate limits then protect the
diary. Open macros only when you need to: for example, to connect
Claude or ChatGPT, or to use the iPhone app without Tailscale.

The node keeps its last serve config in its state directory. On each start, `containerboot` clears
that config and then applies the selected file, but tailscaled has already loaded the old config by
then. For a few seconds after a start, a previous Funnel config can be live again if the tailnet
policy still gives `tag:macros` the `funnel` node attribute. The order of the steps below prevents
that.

### Check after every exposure change

```sh
mc exec tailscale tailscale serve status --json
mc exec tailscale tailscale funnel status
```

For `tailnet`, the JSON has no `AllowFunnel` key, and `funnel status` shows no Funnel. For `funnel`,
`AllowFunnel` lists only your host name on port 443.

### Turn Funnel on

1. Add the `funnel` node attribute for `tag:macros` to the tailnet policy. If the file already has
   a `nodeAttrs` section, add the entry to it:

   ```json
   "nodeAttrs": [
     { "target": ["tag:macros"], "attr": ["funnel"] }
   ]
   ```

2. Set `MACROS_EXPOSURE=funnel` in `.env`. Change nothing else.
3. Run `mc up -d`, then do the check above.

### Turn Funnel off

Do the steps in this order:

1. Remove the `funnel` node attribute for `tag:macros` from the tailnet policy. Check that no
   other `nodeAttrs` rule gives the attribute to this node. When the policy has reached the node,
   Tailscale sends it no Funnel traffic, even if an old config is still active.
2. Set `MACROS_EXPOSURE=tailnet` in `.env`.
3. Run `mc up -d`, then do the check above.
4. From a device that is not on your tailnet, check that the address no longer answers.

An unknown value, such as a typo, stops the deploy at `exposure-check`, and a new sidecar does not
start. A sidecar that was already running can keep its old config. Run `mc ps -a` and the check
above to see what runs, then correct the value and deploy again.

## Import the CoFID labelling dataset

The import loads the UK Composition of Foods Labelling dataset (Quadram Institute Bioscience) as
generic foods. Do it once, and again for a newer edition.

The dataset is licensed CC BY-NC-SA 4.0, which allows household, non-commercial use. Do not commit
the file or any of its rows to a repository. The web app credits the dataset, links the licence,
and states the changes that macros makes, on the Account page.

1. Download the labelling dataset (`.xlsx`) from https://fnnbri.quadram.ac.uk/labelling/ (needs a
   login). Copy it to the host.
2. Stream the file into the worker container. It is not copied into the container:

   ```sh
   mc exec -T worker macros import cofid - < Labelling-dataset-2021_watercress-corrected.xlsx
   ```

   The first run prints `CoFID 2021: read 2887, inserted 2887, updated 0, unchanged 0`.
3. Delete the copy on the host.

The import accepts only files it knows by their SHA-256, and takes the edition year from that
list (`COFID_EDITIONS` in `server/src/foods/cofid-command.ts`). Any other file is refused before it
is parsed. A new edition needs a reviewed code change: its hash, and its layout in
`shared/src/normalisers/cofid.ts`.

The import stores the whole file in one transaction, or nothing. It refuses, and writes nothing, when:

- the file is larger than 20 MiB, or its hash is not known;
- the header layout is not the expected one, cell by cell;
- any row is not valid: a bad food code, a name longer than 200 characters, a nutrient value that
  is not a number, blank, `N` or `Tr`, implausible energy, or a repeated food code. Up to 20 such rows are listed with their row
  numbers and reasons;
- the sheet has no data rows.

A rerun of the same edition with the same macros version changes nothing (`unchanged 2887`). A
newer edition, or a macros update that changes how the import reads the file, updates the foods
that the file contains. Foods that only an older edition contains stay.

## Food data from Open Food Facts

The worker keeps the Open Food Facts foods for the UK and Ireland up to date. It starts with one
seed from the Hugging Face Parquet export and then applies the daily delta files.

### First seed

1. Set `OFF_USER_AGENT_CONTACT` in `.env`, for example to an email address you choose. Open Food
   Facts asks every client to name a contact. The worker does not sync while it is empty.
2. Run `mc up -d`, then queue the seed:

   ```sh
   mc exec worker macros reseed off
   ```

   The command pins the newest revision of the export. To pin a given revision, add
   `--revision REVISION`, with the 40-character commit id of the export for `REVISION`. The command refuses a snapshot that is older than the
   oldest delta file, because the time between could never be filled.
3. Watch the seed with `mc exec worker macros sync status`. The worker downloads the export (8.0 GB
   in October 2026), filters it to the UK and Ireland, and checks it before the merge: the row
   count, the energy coverage, duplicate codes, the newest edit against the snapshot time, and a
   sample of known products. A failed check quarantines the seed unit and sends an alert. The
   worker deletes the download when the seed ends. The seed refuses to start with less than 26 GiB
   free in the worker's temp directory.

### Later

- The deltas resume up to 48 hours before the snapshot time.
- If the worker is down for longer than the index keeps files (about 14 days), the missing time
  becomes an open gap. Run `mc exec worker macros reseed off` again. A seed closes every open gap
  that ends before its snapshot time.
- A quarantined unit blocks the units after it. `mc exec worker macros sync status` shows its unit
  id. Use `mc exec worker macros sync retry off UNIT` or
  `mc exec worker macros sync skip off UNIT --reason "..."`, with that id for `UNIT`. A skip records
  an open gap.

Set `ALERT_WEBHOOK_URL` to get sync alerts as JSON at an https URL. Without it, the worker writes
them to its log only.

## Back up and restore

[restore-test.md](restore-test.md) describes `deploy/backup.sh`, the restore test, and a real
restore.

## Update

```sh
git pull --ff-only
mc up -d --build
mc ps -a
```

`migrate` must exit with code 0. Take a backup before you update.

## Apple Health

The iPhone app syncs with Apple Health by itself. For an iPhone without the app,
[health-shortcut.md](health-shortcut.md) describes an Apple Shortcut that sends each finished day.
