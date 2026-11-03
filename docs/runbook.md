# Runbook

## Backups and the restore test

Plan steps 1.13 and 1.15 (SDD 15). The macros repository holds the backup items and the restore
test. The nightly run itself lives in `host-stacks/scripts/backup/backup.sh`, so you enable it
there. Do the steps below after the first deploy of the `macros` stack (step 1.14).

### 1. Add the macros items to backup.sh

In `~/projects/host-stacks` on your workstation:

1. Open `scripts/backup/backup.sh`.
2. Copy everything below the header comment of `deploy/backup/macros-backup-items.sh` in this
   repository: the `MACROS_PG_CONTAINER` and `MACROS_LOCK_WAIT` lines, `backup_macros_db`,
   `publish_macros_dump`, `prune_macros_dumps`, and `backup_macros_tailscale`. Paste them after
   `backup_other_app`. The items need `flock` (util-linux), which Raspberry Pi OS includes.
3. Add these lines at the end of `backup_host()`:

   ```
   try "macros postgres"  backup_macros_db
   try "macros tailscale" backup_macros_tailscale
   ```

4. Add two rows to the host table in `scripts/backup/README.md`:

   | Host | Item | How |
   |---|---|---|
   | host | macros Postgres | `pg_dump -Fc` streamed to `backups/host/macros-db/{daily,weekly}/`, decoded to the end with `pg_restore --file=/dev/null` |
   | host | macros sidecar state (`~/data/macros/tailscale`) | copy, a secret |

5. Add a restore row as well: "macros: see `docs/restore-test.md` in the macros repository".
6. Commit and push, then pull on host. Cron runs `/home/user/repos/host-stacks`:

   ```
   ssh host 'cd ~/repos/host-stacks && git pull --ff-only'
   ```

### 2. Check the container name and do a dry run on host

```
ssh host
docker ps --filter name=postgres --format '{{.Names}}'     # expect macros-postgres-1
~/repos/host-stacks/scripts/backup/backup.sh host
ls -l /mnt/nas/backups/host/macros-db/daily/
```

The run logs `ok  macros postgres` and `ok  macros tailscale`. If the container has another name,
set `MACROS_PG_CONTAINER` in the pasted block.

The item decodes the whole dump with `pg_restore --file=/dev/null` before it publishes it. Do not
use `pg_restore --list` for this check: it reads only the table of contents, and it accepts a dump
whose data is cut short (verified on Postgres 17). Decoding does not prove that the data restores.
The restore test (step 5) is the real check of the data.

To check a dump by hand:

```
docker exec -i macros-postgres-1 pg_restore --file=/dev/null < /mnt/nas/backups/host/macros-db/daily/$(date +%F).dump && echo decodes
```

### 3. Failure signal

`backup.sh` has no alert of its own. A failed item makes the run exit non-zero, and the run logs
`ERROR: N item(s) failed: ...` to `~/backup.log`. A macros dump that `pg_restore` cannot
decode is deleted, not kept, so a bad night never replaces a good dump in the retention window.
Overlapping runs take turns on `macros-db/.lock`; a run that waits longer than `MACROS_LOCK_WAIT`
seconds (default 600) fails the item. To
get an alert, wire the cron line to `ALERT_WEBHOOK_URL` or to the heartbeat script. That is a
`host-stacks` change and is not part of this step.

### 4. Retention and size

The script keeps 7 dailies and 4 weeklies, as for the other items. The dumps sit beside the
nightly tarballs, not inside them, and are never staged in `/dev/shm`. The dump is small until
M3 imports Open Food Facts. After the M3 seed, check its size against free space on the NAS.

### 5. Run the restore test

On host, from the macros checkout that Komodo deploys:

```
deploy/restore-test.sh
```

It must print `RESTORE TEST: PASS`. Run it after the first night with a dump, then after each
milestone that adds tables. `docs/restore-test.md` describes each check.

### 6. The sidecar state is a secret

`~/data/macros/tailscale` is the node identity of `macros` on the tailnet. Anyone with it can act
as the node and serve its hostname, also through Funnel once P4 turns it on. The NAS share needs
credentials, but the archives are not encrypted, which is the same trade-off as for the host's own
`tailscaled.state`. Before any rebuild, restore this directory first, or delete the old node in
the Tailscale admin console. A new node named `macros-1` would change the passkey RP ID and break
every passkey (SDD 7).

## Exposure phases

Production runs on the tailnet only until the user approves public access (plan, "Rollout phases").
`MACROS_EXPOSURE` in the Komodo stack Environment controls the Tailscale sidecar. See
`deploy/README.md`, "Exposure".

The node keeps its last serve config in its state volume. On each start, `containerboot` clears that
config and then applies the selected file, but tailscaled has already loaded the old config by
then. For a few seconds after a start, a previous Funnel config can be live again if the tailnet
policy still gives `tag:macros` the `funnel` node attribute. The order below prevents that.

### Check after every exposure change

Run this on host after each deploy that sets or changes `MACROS_EXPOSURE`:

```
docker exec macros-tailscale-1 tailscale serve status --json
docker exec macros-tailscale-1 tailscale funnel status
```

For `tailnet`, the JSON has no `AllowFunnel` key, and `funnel status` shows no Funnel. For `funnel`,
`AllowFunnel` lists only `macros.example.ts.net:443`.

### P2 and P3: tailnet only

1. Leave `MACROS_EXPOSURE` unset, or set it to `tailnet`.
2. Do not add the `funnel` node attribute to the tailnet policy.
3. Deploy, then do the check above.

### P4: public

Do these steps only after the user approves P4.

1. Add the `funnel` node attribute for `tag:macros` to the tailnet policy.
2. Set `MACROS_EXPOSURE=funnel` in the Komodo stack Environment. Change nothing else.
3. Redeploy, then do the check above.

### Turn Funnel off

Do the steps in this order:

1. Remove the `funnel` node attribute for `tag:macros` from the tailnet policy. From this point the
   coordination server sends no Funnel traffic to the node, even if an old config is still active.
2. Remove `MACROS_EXPOSURE` from the Komodo stack Environment, or set it to `tailnet`.
3. Redeploy, then do the check above.

An unknown value, such as a typo, stops the deploy at `exposure-check`, and the sidecar refuses to
start. Nothing new is exposed. Correct the value and redeploy.

## Manage users

Plan step 3.14. The admin API and the web admin pages are off unless `ADMIN_ENABLED=true`. With
the API off, every `/api/admin/` path answers 404 on both listeners. Do the admin actions with the
`macros` command in the server container. Shell access on host is the authority for these commands,
so they need no sign-in. The audit log records each action with no actor and `via: "host"`.

Run each command from your workstation:

```sh
ssh host 'docker exec macros-server-1 macros user list'
ssh host 'docker exec macros-server-1 macros invite "Display Name"'
ssh host 'docker exec macros-server-1 macros user disable "Display Name"'
ssh host 'docker exec macros-server-1 macros user enable "Display Name"'
ssh host 'docker exec macros-server-1 macros recovery-link "Display Name"'
```

- `user list` prints the user id, the role, `active` or `disabled`, and the display name of each
  user.
- `invite` prints a single-use invite link and its expiry time. The link works for 7 days. Send it
  to the new user directly. The new user gets the member role.
- `user disable` ends the user's sessions, disconnects their apps, and refuses their sign-in. It
  refuses to disable the last active admin.
- `user enable` lets the user sign in again. The user must reconnect their apps.
- `recovery-link` prints a recovery link that works for 10 minutes. It removes the user's passkeys
  when the user redeems it.

Name the user by user id, or by display name in any case. If the name matches no user or several
users, the command lists the matches, changes nothing, and exits with code 1. Then use the user
id. A usage error exits with code 64.

### Turn on the web admin pages for a short time

1. Set `ADMIN_ENABLED=true` in the Komodo stack Environment.
2. Redeploy. The server logs `[Admin] Admin routes are on` at start-up.
3. Open `https://macros.example.ts.net:8443/admin` on the tailnet and sign in as an admin.
4. When you finish, remove `ADMIN_ENABLED` from the Komodo stack Environment, or set it to `false`.
5. Redeploy. The server logs `[Admin] Admin routes are off` at start-up.

Any value other than empty, `true`, or `false` stops the server at start-up.

## Import the CoFID labelling dataset

Plan step 2.9. The import loads the UK Composition of Foods Labelling dataset (Quadram Institute
Bioscience) as generic foods. Do it once after the first deploy, and again only for a newer edition.

The dataset is licensed CC BY-NC-SA 4.0, which allows household, non-commercial use. Do not commit
the file or any of its rows to the repository. The app credits the dataset, links the licence, and
states its changes in each CoFID food's notes.

1. Download the labelling dataset (`.xlsx`) from https://fnnbri.quadram.ac.uk/labelling/ (needs a
   login).
2. Copy it to host:

   ```
   scp Labelling-dataset-2021_watercress-corrected.xlsx host:/tmp/cofid-2021.xlsx
   ```

3. On host, stream the file into the worker container. It is not copied into the container:

   ```
   docker exec -i macros-worker-1 macros import cofid - < /tmp/cofid-2021.xlsx
   ```

   The first run prints `CoFID 2021: read 2887, inserted 2887, updated 0, unchanged 0`.
4. Delete the copy on host:

   ```
   rm /tmp/cofid-2021.xlsx
   ```

The import accepts only files it knows by their SHA-256, and takes the edition year from that
list (`COFID_EDITIONS` in `server/src/foods/cofid-command.ts`). Any other file is refused before it
is parsed. A new edition needs a reviewed code change: its hash, and its layout in
`shared/src/normalisers/cofid.ts`.

The import stores the whole file in one transaction, or nothing. It refuses, and writes nothing, when:

- the file is larger than 20 MB, or its hash is not known;
- the header layout is not the expected one, cell by cell;
- any row is not valid: a bad food code, a name longer than 200 characters, a value that is not a
  number, implausible energy, or a repeated food code. Up to 20 such rows are listed with their row
  numbers and reasons;
- the sheet has no data rows.

A rerun of the same edition changes nothing (`unchanged 2887`). A newer edition updates the foods
that it contains. Foods that only an older edition contains stay.

## Food data from Open Food Facts

The worker keeps the Open Food Facts foods for the UK and Ireland up to date (SDD 11). It starts with
one seed from the Hugging Face Parquet export and then applies the daily delta files.

### First seed

1. Set `OFF_USER_AGENT_CONTACT` in the stack, for example to an email address you choose. Open Food
   Facts asks every client to name a contact. The worker does not sync while it is empty.
2. Deploy, then queue the seed in the worker container:

   ```sh
   docker exec macros-worker-1 macros reseed off
   ```

   The command pins the newest revision of the export. To pin a given revision, add
   `--revision <40-character commit id>`. The command refuses a snapshot that is older than the
   oldest delta file, because the time between could never be filled.
3. Watch the seed with `docker exec macros-worker-1 macros sync status`. The worker downloads the
   export (8.0 GB in October 2026), filters it to the UK and Ireland, and checks it before the merge:
   the row count, the energy coverage, duplicate codes, the newest edit against the snapshot time,
   and a sample of known products. A failed check quarantines the seed unit and sends an alert. The
   worker deletes the download when the seed ends. The seed refuses to start with less than 26 GiB
   free in the worker's temp directory.

### Later

- The deltas resume 48 hours before the snapshot time. The worker reads the delta index at most once
  an hour.
- If the worker is down for longer than the index keeps files (about 14 days), the missing time
  becomes an open gap. Run `macros reseed off` again. A seed closes every open gap that ends before
  its snapshot time.
- A quarantined unit blocks the units after it. Use `macros sync retry off <unit>` or
  `macros sync skip off <unit> --reason "..."`. A skip records an open gap.

## Apple Health export

Plan step 4.9 (SDD F15, 12.3). An Apple Shortcut on each person's iPhone writes the energy and macro
totals of each finished day to Apple Health. Data goes into Health only. Nothing comes back, and
exercise is not sent.

The shortcut calls `POST /api/health-export/claim` with a Health export token. Each call claims at
most one day: the oldest ready day. A day is ready when all of these are true:

- It is on or after the token's start date.
- It is before today in the profile time zone.
- No claim has handed it out yet.
- It is completed ("Complete diary"), or it is at least 2 days old and has at least one entry.

A completed day with no entries sends zeros. A day with no entries and no completion is never sent.

The server knows that it handed a day to the shortcut. It does not know whether Health stored the
samples. The day view shows "Sent to the Health shortcut" for a claimed day, and "Changed since
then" when the day's values changed after the claim.

Before you release the export, do the checks in "Checks on each iPhone" below on both iPhones
(SDD 19, K18). They are not done yet.

### Network

The URL is `https://macros.example.ts.net/api/health-export/claim`. The tailnet listener on
port 8443 also serves it. Until Funnel is on (phase P4), the iPhone reaches it only while Tailscale
is connected. If the automation runs while Tailscale is off, the request fails before it reaches the
server, and no day changes.

### Create a token

Create each person's token on host. macros has no web page for tokens.

1. Create the token. Give it a label that names the iPhone:

   ```sh
   ssh host 'docker exec macros-server-1 macros health-token create Jordan "Jordan'"'"'s iPhone"'
   ```

   The user is a user id or a display name, as for `macros user`. The token starts at today in the
   user's time zone. Add a start date (`YYYY-MM-DD`) after the label only for days that are not in
   Health yet: the shortcut sends every ready day from the start date on.
2. Copy the token from the output. macros shows it only once. Put it into the shortcut in the next
   step, then clear the terminal.

Each person uses their own token on their own iPhone. A user can have at most 3 live tokens. Revoke
a token when you replace or lose the iPhone:

```sh
ssh host 'docker exec macros-server-1 macros health-token list Jordan'
ssh host 'docker exec macros-server-1 macros health-token revoke Jordan <token id>'
```

The audit log records host-created and host-revoked tokens with `via: host`.

### Build the setup test shortcut

The setup test reads a fixed day and writes nothing to Health. It checks the request, the JSON
parsing, and the date of `at`. It checks positive values only (1, 2, 3, and 4). It does not check
null or zero values: do the checks in "Checks on each iPhone" on both iPhones before the first real
claim.

In the Shortcuts app, create a shortcut named "macros Health test" with these actions, in this
order. "Rename the output" means: tap the action's output variable and rename it.

1. **Text**. Content: the token. Rename the output to `Token`.
2. **Get Contents of URL**.
   - URL: `https://macros.example.ts.net/api/health-export/claim`.
   - Method: POST.
   - Headers: key `Authorization`, value the text `Bearer ` (with the space) followed by the
     `Token` variable. Key `Content-Type`, value `application/json`.
   - Request Body: JSON, with one field: key `test`, type Boolean, value True.
   - Rename the output to `Response`.
3. **Get Dictionary Value**. Get: Value. Key: `day`. Dictionary: `Response`. Rename the output to
   `Day`.
4. **Get Dictionary Value**. Key: `at`. Dictionary: `Day`. Rename the output to `At`.
5. **Get Dates from Input**. Input: `At`. Rename the output to `Sample date`.
6. **Get Dictionary Value**. Key: `energy_kcal`. Dictionary: `Day`. Rename the output to `Energy`.
7. **Get Dictionary Value**. Key: `protein_g`. Dictionary: `Day`. Rename the output to `Protein`.
8. **Get Dictionary Value**. Key: `carbohydrate_g`. Dictionary: `Day`. Rename the output to
   `Carbohydrates`.
9. **Get Dictionary Value**. Key: `fat_g`. Dictionary: `Day`. Rename the output to `Fat`.
10. **Show Result**. Text: `Energy`, `Protein`, `Carbohydrates`, `Fat`, and `Sample date`, one per
    line.

Run it. It must show 1, 2, 3, and 4, and today at 12:00.

The response is `{"day": {"date": "<today>", "at": "<today>T12:00:00+00:00", "energy_kcal": 1,
"protein_g": 2, "carbohydrate_g": 3, "fat_g": 4}}`. The offset in `at` is the offset of the profile
time zone on that date.

### Build the export shortcut

Create a shortcut named "macros Health export" with these actions, in this order. The shortcut
computes `Sample date` once per day, before the four samples, and every sample uses it.

1. **Text**. Content: the token. Rename the output to `Token`.
2. **Repeat**. Repeat 14 times. Actions 3 to 21 go inside it.
3. **Get Contents of URL**. The same settings as in the setup test, except the Request Body field
   `test`, which is False. Rename the output to `Response`.
4. **Get Dictionary Value**. Get: Value. Key: `day`. Dictionary: `Response`. Rename the output to
   `Day`.
5. **If**. Input: `Day`. Condition: does not have any value.
6. **Stop This Shortcut**. This ends the run when no day is ready (`{"day": null}`) or the request
   failed.
7. **End If**.
8. **Get Dictionary Value**. Key: `at`. Dictionary: `Day`. Rename the output to `At`.
9. **Get Dates from Input**. Input: `At`. Rename the output to `Sample date`.
10. **Get Dictionary Value**. Key: `energy_kcal`. Dictionary: `Day`. Rename the output to `Energy`.
11. **If**. Input: `Energy`. Condition: has any value.
12. **Log Health Sample**. Type: Dietary Energy. Value: `Energy`. Unit: kcal. Tap "Show More" and
    set Date to `Sample date`. Then **End If**.
13. **Get Dictionary Value**. Key: `protein_g`. Dictionary: `Day`. Rename the output to `Protein`.
14. **If**. Input: `Protein`. Condition: has any value.
15. **Log Health Sample**. Type: Protein. Value: `Protein`. Unit: g. Date: `Sample date`. Then
    **End If**.
16. **Get Dictionary Value**. Key: `carbohydrate_g`. Dictionary: `Day`. Rename the output to
    `Carbohydrates`.
17. **If**. Input: `Carbohydrates`. Condition: has any value.
18. **Log Health Sample**. Type: Carbohydrates. Value: `Carbohydrates`. Unit: g. Date:
    `Sample date`. Then **End If**.
19. **Get Dictionary Value**. Key: `fat_g`. Dictionary: `Day`. Rename the output to `Fat`.
20. **If**. Input: `Fat`. Condition: has any value.
21. **Log Health Sample**. Type: Total Fat. Value: `Fat`. Unit: g. Date: `Sample date`. Then
    **End If**.
22. **End Repeat**.

Rules for the actions:

- Bind every Value field to its own variable. A Value left empty or bound to the wrong variable
  writes the wrong number.
- Bind every Date field to `Sample date`. A Date left empty defaults to now, and the sample goes on
  the wrong day. If the action also shows an End Date, set it to `Sample date` too.
- Keep the `test` field in the Request Body. A body of `{"test": false}` claims a real day, as `{}`
  does. Without a field, Shortcuts can send an empty body, and the server refuses a body that is not
  JSON.
- A null value means that no entry of the day knows the nutrient. The "If" action skips that
  sample. A value of 0 is a real zero, and the shortcut writes it.

Run the shortcut once by hand. iOS asks for permission to write the four Health types. Allow all
four.

### Set up the automation

1. In the Shortcuts app, open Automation, and add a personal automation.
2. Choose "Time of Day". Set 09:00, Daily.
3. Choose "Run Immediately". Turn off "Notify When Run" if you do not want a notification.
4. Select "macros Health export".

Use one automation on each iPhone. Do not run two copies of the shortcut at the same time with the
same token. The server never hands one day out twice, but the two runs then split the days between
them.

### When a day did not arrive in Health

A day can be partly written. For example, the shortcut writes energy and protein, and then iOS stops
it. The server cannot see what Health holds, so you must clean up Health first. Do the steps in this
order:

1. In macros, open the day. Check that the day view offers "Send to Apple Health again". It offers
   it only when a live token covers the day: the token's start date is on or before the day. If it
   does not, stop here and do not delete anything in Health. Without a covering token, the day is
   never sent again, and the server refuses "Send again" with `409 no_covering_token`. To cover the
   day, create a token with a start date on that day, and put it in the shortcut. Do this only if
   no database restore happened since the day was sent: after a restore, the earlier start date
   can send other days twice.
2. In the Health app, open Browse, Nutrition, and then Dietary Energy. Tap "Show All Data". Delete
   every sample from "Shortcuts" on that date.
3. Do the same for Protein, Carbohydrates, and Total Fat.
4. In macros, choose "Send to Apple Health again". This clears the claim of that day.
5. Run "macros Health export" by hand, or wait for the automation.

If you skip steps 2 and 3, Health shows the samples of that day twice.

"Changed since then" in the day view means that you changed the day after the claim, for example
after you completed the day early. Do the same steps to send the new values.

### Errors

- `401 invalid_token`: the token is revoked, or it ended at a recovery, a suspension, or a database
  restore. Re-enabling an account does not bring a token back. Create a new token and paste it into
  the shortcut. The new token starts today, so it does not send old days again.
- `429 rate_limited`: too many requests. Wait for the time in the `Retry-After` header. Ten requests
  without a live token in a minute from one IP address get 429 for the rest of that minute. A live
  token is not affected by that limit. It can make 60 accepted requests in an hour.
- `400`: the body is not JSON, or it has a field other than `test`.

### After a database restore

`deploy/restore/revoke-restored-auth.sql` revokes every Health export token. Create a new token for
each person with `macros health-token create`, and paste it into their shortcut. Days that were
sent after the backup look unsent in the restored database, but the new token starts at today, so
the shortcut does not send them again.

### Checks on each iPhone

The setup test checks positive values only. Do these checks on both iPhones before the first real
claim, and record the result in the plan (SDD 19, K18). They are not done yet.

Checks 1 to 3 use a copy of the export shortcut that reads a fixed response instead of the server:

1. Duplicate "macros Health export" as "macros Health K18". Delete its **Text** and **Get Contents
   of URL** actions. In their place, add a **Text** action with this content, then a **Get
   Dictionary from Input** action on it, and rename that output to `Response`:

   ```
   {"day": {"date": "2026-01-01", "at": "2026-01-01T12:00:00+00:00", "energy_kcal": 0, "protein_g": null, "carbohydrate_g": 7.5, "fat_g": null}}
   ```

   Replace the **Repeat** with its contents, so the shortcut runs once.
2. Run it. Health must get exactly two samples on 1 January 2026 at 12:00: Dietary Energy 0 kcal
   and Carbohydrates 7.5 g. Protein and Total Fat get no sample: the "If" actions skip null values.
   If Health refuses a 0 sample, or a null value writes a sample, stop and record it in the plan.
3. Check that 7.5 arrives as 7.5 with the iPhone's region settings. Then delete the two samples in
   the Health app, and delete the shortcut.

Checks 4 and 5 need real claims:

4. Each sample is on the right day in Health, at 12:00. Check one day before and one day after a
   change to or from summer time.
5. Check how Health shows a sample's day after you travel to another time zone. The server keeps
   noon in the profile time zone.
