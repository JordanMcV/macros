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
# The dump is written to a unique temporary name (mktemp, beside the target) and renamed only after
# pg_restore decodes all of it, so a truncated file never takes the place of a good one in the
# retention window. pg_restore --list is not enough: it reads only the table of contents, which
# pg_dump writes first, and accepts a dump whose data is cut short. Decoding does not prove the data
# restores; the restore test is the real check (docs/runbook.md).
#
# One run at a time: publication and pruning hold an flock on macros-db/.lock, so overlapping runs
# cannot share or prune each other's files. A run that cannot get the lock in MACROS_LOCK_WAIT
# seconds fails. Temporary files are removed on every exit path; any left by a killed run are
# removed by the next run once they are a day old.
#
# backup.sh calls items through try, inside an if, where errexit does not apply. Every command here
# therefore checks its own status and returns non-zero, so a failed step can never log "ok".
MACROS_LOCK_WAIT="${MACROS_LOCK_WAIT:-600}"

backup_macros_db() {
  local dir="${NAS_ROOT}/${PROFILE}/macros-db"
  mkdir -p "${dir}/daily" "${dir}/weekly" || return 1
  # A subshell, so the lock, the cleanup trap, and the list of temporary files end with it.
  (
    MACROS_PARTIALS=()
    trap 'rm -f ${MACROS_PARTIALS[@]+"${MACROS_PARTIALS[@]}"}' EXIT
    trap 'exit 1' HUP INT TERM
    if ! flock -w "${MACROS_LOCK_WAIT}" 9; then
      log "          macros dump: another run holds ${dir}/.lock"
      exit 1
    fi
    publish_macros_dump "${dir}"
  ) 9> "${dir}/.lock"
}

publish_macros_dump() {
  local dir="$1"
  local final="${dir}/daily/${DATE}.dump"
  local weekly="${dir}/weekly/${DATE}.dump"

  find "${dir}/daily" "${dir}/weekly" -maxdepth 1 -name '*.partial.*' -mmin +1440 -exec rm -f {} + || return 1

  local partial
  partial="$(mktemp "${final}.partial.XXXXXX")" || return 1
  MACROS_PARTIALS+=("${partial}")
  docker exec "${MACROS_PG_CONTAINER}" pg_dump -U macros -d macros -Fc > "${partial}" || return 1

  # A dump that pg_restore cannot decode to the end is not a backup. It runs inside the container,
  # so the host needs no Postgres client.
  if [ ! -s "${partial}" ]; then
    log "          macros dump ${DATE} is empty"
    return 1
  fi
  if ! docker exec -i "${MACROS_PG_CONTAINER}" pg_restore --file=/dev/null < "${partial}"; then
    log "          macros dump ${DATE} does not decode with pg_restore"
    return 1
  fi
  # mv onto a directory moves the file inside it, where cleanup and pruning never look.
  if [ -d "${final}" ]; then
    log "          macros dump: ${final} is a directory"
    return 1
  fi
  mv "${partial}" "${final}" || return 1
  [ -f "${final}" ] || return 1
  # The size is information only: the dump is already published, so a failing du logs "size unknown"
  # and does not fail the item.
  local usage
  if usage="$(du -h -- "${final}")" && [ -n "${usage}" ]; then
    log "          macros dump ${usage%%[[:space:]]*}"
  else
    log "          macros dump published, size unknown"
  fi

  # Sunday's dump is also that week's weekly copy, published the same way.
  if [ "${DOW}" = "7" ]; then
    local weekly_partial
    weekly_partial="$(mktemp "${weekly}.partial.XXXXXX")" || return 1
    MACROS_PARTIALS+=("${weekly_partial}")
    cp "${final}" "${weekly_partial}" || return 1
    if [ -d "${weekly}" ]; then
      log "          macros dump: ${weekly} is a directory"
      return 1
    fi
    mv "${weekly_partial}" "${weekly}" || return 1
    [ -f "${weekly}" ] || return 1
  fi
  prune_macros_dumps "${dir}/daily" "${DAILY_KEEP}" || return 1
  prune_macros_dumps "${dir}/weekly" "${WEEKLY_KEEP}" || return 1
}

# prune() in backup.sh only matches *.tar.gz, so the dumps get their own copy of it. The listing is
# taken and checked before anything is deleted, and a failed delete fails the item. Only regular
# files named like this script's own dumps count, so no other name, and no name with a newline in
# it, can reach the count or the delete.
prune_macros_dumps() {
  local dir="$1" keep="$2"
  local found listing count old
  found="$(find "${dir}" -maxdepth 1 -type f \
    -name '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].dump')" || return 1
  [ -n "${found}" ] || return 0
  listing="$(printf '%s\n' "${found}" | sort)" || return 1
  count="$(printf '%s\n' "${listing}" | wc -l)" || return 1
  [ "${count}" -le "${keep}" ] && return 0
  count=$((count - keep))
  while IFS= read -r old; do
    [ "${count}" -gt 0 ] || break
    rm -f -- "${old}" || return 1
    log "  pruned  macros-db/$(basename "$(dirname "${old}")")/$(basename "${old}")"
    count=$((count - 1))
  done <<< "${listing}"
}

# The sidecar's tailscaled state: node "macros", its tailnet identity and its certificate. Losing
# it means a new node, which Tailscale names macros-1 if the old one still exists, and that changes
# the passkey RP ID and breaks every enrolled passkey (SDD 7). It is small and goes into the nightly
# tarball like the host's own tailscaled.state. Treat it as a secret: it is enough to impersonate
# the node on the tailnet and to serve the Funnel hostname.
#
# root_copy does not check its sudo chown. A copy still owned by root would make the nightly tar
# fail or skip it, so the item checks that everything it staged belongs to this user. The node
# identity is tailscaled.state; a copy without a readable, non-empty one is not a backup. cp -r
# copies into an existing destination as a subdirectory, which would keep a stale state file at the
# checked path, so an existing destination (left by a killed run) fails the item.
backup_macros_tailscale() {
  local dest="${STAGE}/macros-tailscale"
  local foreign
  if [ -e "${dest}" ]; then
    log "          macros tailscale: ${dest} already exists"
    return 1
  fi
  root_copy "${HOME}/data/macros/tailscale" "${dest}" || return 1
  foreign="$(find "${dest}" ! -user "$(id -u)" -print)" || return 1
  if [ -n "${foreign}" ]; then
    log "          macros tailscale: the staged copy is not owned by $(id -un)"
    return 1
  fi
  if [ ! -f "${dest}/tailscaled.state" ] || [ ! -s "${dest}/tailscaled.state" ] ||
    [ ! -r "${dest}/tailscaled.state" ]; then
    log "          macros tailscale: no readable tailscaled.state in the staged copy"
    return 1
  fi
}
