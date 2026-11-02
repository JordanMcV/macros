# Restore test

Plan step 1.15 (SDD 15). The test proves that a nightly dump restores into a working database, and
that nothing authenticated against the old database survives the restore.

## What it does

`deploy/restore-test.sh` takes a dump and does the following:

1. It starts an isolated compose project, `macros-restore-test` (`deploy/compose.restore-test.yaml`).
   The project has its own named volume and an internal network with no egress. It has no
   Tailscale sidecar, no worker, no server, and an empty `ALERT_WEBHOOK_URL`.
2. It reads the dump with `pg_restore --list`, then restores it with `pg_restore --exit-on-error`.
3. It runs the migrations with the production image (`macros:local`, or `MACROS_IMAGE`), as the
   `migrate` service does on a deploy.
4. It runs the checks in `deploy/restore/checks.sql`:
   - Users are present, and at least one is an admin.
   - Every user has a passkey, and every profile has a Better Auth user.
   - JWKS signing keys are present.
   - The audit trail is present.
5. From M2, it also checks that diary entries and servings point at existing foods. Until those
   tables exist, the script prints `skip`.
6. It runs `deploy/restore/revoke-restored-auth.sql`, then checks that no session, active grant,
   refresh token, or live Health export token is left.
7. It prints `RESTORE TEST: PASS` or `RESTORE TEST: FAIL` with the failed checks, and exits 0 or 1.
8. It removes the isolated project and its volume, unless you pass `--keep`.

## Run it

Run it on host from the macros checkout that Komodo deploys:

```
deploy/restore-test.sh                       # newest dump in /mnt/nas/backups/host/macros-db/daily
deploy/restore-test.sh /path/to/2026-11-02.dump
deploy/restore-test.sh --keep                # leave the stack up for inspection
```

The migrate step needs the `macros:local` image, which the deployed stack builds. To test against
another build, set `MACROS_IMAGE`.

## Revoking authentication after a real restore

`revoke-restored-auth.sql` is also step one after every real restore into production, before
the server starts. It does the following in one transaction:

- Moves every user's auth epoch.
- Deletes all sessions, refresh tokens, access tokens, consents, pending authorization codes,
  and step-up challenges.
- Revokes every grant and every Apple Health export token.
- Expires open invite, device, and recovery links.

Users then sign in again and reconnect Claude or ChatGPT. Each person also creates a new Health
export token and puts it in their shortcut (runbook, "Apple Health export"). Passkeys and JWKS signing keys are
kept, so existing passkeys still work.

```
docker exec -i macros-postgres-1 psql -U macros -d macros -v ON_ERROR_STOP=1 < deploy/restore/revoke-restored-auth.sql
```

## What it does not check

- **Sign-in against the restored data.** Passkeys are bound to the RP ID
  `macros.example.ts.net`, and the isolated stack does not serve that host. A sign-in
  check needs the real hostname, so it happens only in a real restore.
- **Whether the JWKS private keys decrypt with the current `BETTER_AUTH_SECRET`.** The test
  checks only that the keys exist. A changed secret makes Better Auth fail to sign tokens after
  a restore. Keep the secret in 1Password with the backups.
