# Back up, test a backup, and restore

The commands use the `mc` function from [setup.md](setup.md), step 5.

## What to back up

| Item | Why |
|---|---|
| The database | Every diary, food, goal and sign-in record. |
| `${MACROS_DATA_DIR}/tailscale` | The identity of the `macros` node on your tailnet. Without it, a rebuilt node can get the name `macros-1`, which changes the passkey RP ID and breaks every passkey. |
| `BETTER_AUTH_SECRET` from `.env` | The restored database holds signing keys that only this secret decrypts. |

All three are secrets. Anyone with the node state can act as the node on your tailnet and serve its
host name, also through Funnel if the tailnet policy allows it.

## Back up

`deploy/backup.sh` writes both items into a target directory:

```sh
MACROS_DATA_DIR=/srv/macros deploy/backup.sh /mnt/backup/macros
```

| Path in the target directory | Content |
|---|---|
| `macros-db/daily/YYYY-MM-DD.dump` | `pg_dump -Fc` of the database. The newest 7 are kept (`DAILY_KEEP`). |
| `macros-db/weekly/YYYY-MM-DD.dump` | Sunday's dump. The newest 4 are kept (`WEEKLY_KEEP`). |
| `macros-tailscale/` | A copy of the node state, replaced on each run. |

The script decodes every dump to the end with `pg_restore --file=/dev/null` before it publishes it.
A dump that does not decode is deleted, so a bad night never replaces a good dump. Decoding does
not prove that the data restores: the restore test below is the real check.

Notes:

- The node state belongs to root, so the script copies it with `sudo`. Run the script as a user who
  may run `docker` and `sudo` without a password.
- The script needs `flock` (util-linux). One run at a time holds a lock on `macros-db/.lock`.
- The script does not encrypt. Use a target directory on another machine that only you can read,
  or encrypt the directory with your backup tool.
- The script exits with a code other than 0 when an item fails, and prints
  `ERROR: N item(s) failed`. It sends no alert of its own.
- If compose gives the database container another name than `macros-postgres-1`, set
  `MACROS_PG_CONTAINER`.

A cron line for a nightly run:

```
30 3 * * * cd /home/you/macros && MACROS_DATA_DIR=/srv/macros deploy/backup.sh /mnt/backup/macros >> "$HOME/macros-backup.log" 2>&1
```

## The restore test

The test proves that a dump restores into a working database, and that nothing authenticated
against the old database survives the restore.

```sh
deploy/restore-test.sh /mnt/backup/macros/macros-db/daily/2026-11-02.dump
deploy/restore-test.sh /path/to/a.dump --keep      # leave the stack up for inspection
```

It must print `RESTORE TEST: PASS`. Run it after the first night with a dump, and after an update
that changes the database.

`deploy/restore-test.sh` does the following:

1. It starts an isolated compose project, `macros-restore-test` (`deploy/compose.restore-test.yaml`).
   The project has its own named volume and an internal network with no egress. It has no
   Tailscale sidecar, no worker, no server, and an empty `ALERT_WEBHOOK_URL`.
2. It reads the dump with `pg_restore --list`, then restores it with `pg_restore --exit-on-error`.
3. It runs the migrations with the production image (`macros:local`, or `MACROS_IMAGE`), as the
   `migrate` service does on a deploy.
4. It runs the checks in `deploy/restore/checks.sql`:
   - Users are present.
   - Every user has a passkey, and every profile has a Better Auth user.
   - JWKS signing keys are present.
   - The audit trail is present.
5. It checks that diary entries and servings point at existing foods.
6. It runs `deploy/restore/revoke-restored-auth.sql`, then checks that no session, active grant,
   refresh token, or live Health export token is left.
7. It prints `RESTORE TEST: PASS` or `RESTORE TEST: FAIL` with the failed checks, and exits 0 or 1.
8. It removes the isolated project and its volume, unless you pass `--keep`.

The migrate step needs the `macros:local` image, which `mc up -d --build` builds. The checks expect
at least one user with a passkey, so a dump of an unused installation fails them.

### What it does not check

- **Sign-in against the restored data.** Passkeys are bound to the RP ID, and the isolated stack
  does not serve that host. A sign-in check needs the real host name, so it happens only in a real
  restore.
- **Whether the JWKS private keys decrypt with the current `BETTER_AUTH_SECRET`.** The test checks
  only that the keys exist. A changed secret makes Better Auth fail to sign tokens after a restore.

## Restore for real

Do this on a host with an empty `MACROS_DATA_DIR`. The restore test runs the same database commands
against its isolated project.

1. Install the code and write `.env` as in [setup.md](setup.md), steps 3 and 4. Use the old
   `PUBLIC_ORIGIN`, `RP_ID` and `BETTER_AUTH_SECRET`. Leave `TS_AUTHKEY` empty.
2. Restore the node state before the first start, so the node keeps its name:

   ```sh
   sudo mkdir -p /srv/macros
   sudo cp -r /mnt/backup/macros/macros-tailscale /srv/macros/tailscale
   sudo chown -R root:root /srv/macros/tailscale
   ```

   If you have no copy of the node state, delete the old `macros` machine in the Tailscale admin
   console first, and set a new `TS_AUTHKEY`.
3. Build the image, and start the database only:

   ```sh
   mc build
   mc up -d --wait postgres
   ```

4. Restore the dump, then migrate:

   ```sh
   mc exec -T postgres pg_restore -U macros -d macros --no-owner --exit-on-error < /mnt/backup/macros/macros-db/daily/2026-11-02.dump
   mc run --rm migrate
   ```

5. Revoke everything that was authenticated against the old database. Do this before the server
   starts:

   ```sh
   mc exec -T postgres psql -U macros -d macros -v ON_ERROR_STOP=1 < deploy/restore/revoke-restored-auth.sql
   ```

6. Start the stack, and check the exposure as in setup.md, step 6:

   ```sh
   mc up -d
   ```

`revoke-restored-auth.sql` does the following in one transaction:

- Moves every user's auth epoch.
- Deletes all sessions, refresh tokens, access tokens, consents, pending authorization codes,
  and step-up challenges.
- Revokes every grant, every Apple Health export token and every iPhone app token.
- Expires open invite, device, and recovery links.

Users then sign in again, link the iPhone app again, and reconnect Claude or ChatGPT. A person who
uses the Health Shortcut also creates a new export token ([health-shortcut.md](health-shortcut.md)).
Passkeys and JWKS signing keys are kept, so existing passkeys still work.
