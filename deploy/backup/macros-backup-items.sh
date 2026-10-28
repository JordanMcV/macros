# shellcheck shell=bash
# shellcheck disable=SC2154  # STAGE, NAS_ROOT, PROFILE, DATE, DOW, DAILY_KEEP, WEEKLY_KEEP come from backup.sh.
#
# macros items for host-stacks/scripts/backup/backup.sh (plan step 1.13, SDD 15).
#
# This is not run on its own. Paste the functions below into backup.sh after backup_other_app,
# and add these two lines at the end of backup_host():
#
#   try "macros postgres"  backup_macros_db
#   try "macros tailscale" backup_macros_tailscale
#
# The steps, with commands, are in docs/runbook.md ("Backups and the restore test").

# The Komodo stack is "macros", so compose names the database container macros-postgres-1.
# Check it after the first deploy:  docker ps --filter name=postgres --format '{{.Names}}'
MACROS_PG_CONTAINER="${MACROS_PG_CONTAINER:-macros-postgres-1}"

# pg_dump -Fc from inside the postgres container, streamed straight to the NAS. Unlike every
# other item it is never staged in /dev/shm: once M3 imports Open Food Facts the dump is far larger
# than tmpfs should hold. It lands beside the nightly tarballs rather than inside them:
#
#   backups/host/macros-db/daily/YYYY-MM-DD.dump     7 kept
#   backups/host/macros-db/weekly/YYYY-MM-DD.dump    4 kept, written on Sundays
#
# The dump is written to a .partial name and renamed only after pg_restore --list reads it back,
# so a truncated file never takes the place of a good one in the retention window.
backup_macros_db() {
  local dir="${NAS_ROOT}/${PROFILE}/macros-db"
  local partial="${dir}/daily/${DATE}.dump.partial"
  local final="${dir}/daily/${DATE}.dump"
  mkdir -p "${dir}/daily" "${dir}/weekly"

  docker exec "${MACROS_PG_CONTAINER}" pg_dump -U macros -d macros -Fc > "${partial}" || {
    rm -f "${partial}"
    return 1
  }

  # A dump that pg_restore cannot list is not a backup. Reading the table of contents is cheap and
  # catches truncation; it runs inside the container, so the host needs no Postgres client.
  if ! docker exec -i "${MACROS_PG_CONTAINER}" pg_restore --list < "${partial}" > /dev/null; then
    log "          macros dump ${DATE} is unreadable by pg_restore --list"
    rm -f "${partial}"
    return 1
  fi
  mv "${partial}" "${final}"
  log "          macros dump $(du -h "${final}" | cut -f1)"

  if [ "${DOW}" = "7" ]; then
    cp "${final}" "${dir}/weekly/${DATE}.dump"
  fi
  prune_macros_dumps "${dir}/daily" "${DAILY_KEEP}"
  prune_macros_dumps "${dir}/weekly" "${WEEKLY_KEEP}"
}

# prune() in backup.sh only matches *.tar.gz, so the dumps get their own copy of it.
prune_macros_dumps() {
  local dir="$1" keep="$2"
  local count
  count="$(find "${dir}" -maxdepth 1 -name '*.dump' | wc -l)"
  [ "${count}" -le "${keep}" ] && return 0
  find "${dir}" -maxdepth 1 -name '*.dump' | sort | head -n -"${keep}" | while read -r old; do
    rm -f "${old}"
    log "  pruned  macros-db/$(basename "$(dirname "${old}")")/$(basename "${old}")"
  done
}

# The sidecar's tailscaled state: node "macros", its tailnet identity and its certificate. Losing
# it means a new node, which Tailscale names macros-1 if the old one still exists, and that changes
# the passkey RP ID and breaks every enrolled passkey (SDD 7). It is small and goes into the nightly
# tarball like the host's own tailscaled.state. Treat it as a secret: it is enough to impersonate
# the node on the tailnet and to serve the Funnel hostname.
backup_macros_tailscale() {
  root_copy "${HOME}/data/macros/tailscale" "${STAGE}/macros-tailscale"
}
