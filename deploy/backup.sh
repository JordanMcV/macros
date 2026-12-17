#!/usr/bin/env bash
#
# Backs up a macros deployment: the database, and the Tailscale node state.
#
#   MACROS_DATA_DIR=/srv/macros deploy/backup.sh <target-directory>
#
# It writes into the target directory:
#
#   macros-db/daily/YYYY-MM-DD.dump     pg_dump -Fc of the database, DAILY_KEEP kept (default 7)
#   macros-db/weekly/YYYY-MM-DD.dump    Sunday's dump, WEEKLY_KEEP kept (default 4)
#   macros-tailscale/                   a copy of ${MACROS_DATA_DIR}/tailscale, replaced on each run
#
# MACROS_DATA_DIR is the absolute path from the stack's .env.
#
# Both are secrets. The dump holds every diary and every sign-in record. The node state is enough to
# act as the macros node on your tailnet. Keep the target directory on another machine, readable by
# you only, and encrypt it if the storage is not yours.
#
# The state directory belongs to root, so the copy uses sudo -n. Run the script from cron as a user
# who may run docker and sudo without a password. One run at a time holds a lock on the target
# directory. It exits non-zero when an item fails. Check a dump with deploy/restore-test.sh
# (docs/restore-test.md).
#
# The tests source this file to call one function at a time, so every function checks its own
# commands and returns non-zero on a failure.

# Compose names the database container after the project, which is "macros" in deploy/compose.yaml.
# Check it with:  docker ps --filter name=postgres --format '{{.Names}}'
MACROS_PG_CONTAINER="${MACROS_PG_CONTAINER:-macros-postgres-1}"

# pg_dump -Fc from inside the postgres container, streamed straight to the target directory. With
# the Open Food Facts data the dump is large, so it is never staged in memory or in /tmp.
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
# main calls each item inside an if, where errexit does not apply. Every command here therefore
# checks its own status and returns non-zero, so a failed step can never log "ok".
MACROS_LOCK_WAIT="${MACROS_LOCK_WAIT:-600}"

backup_macros_db() {
  local dir="${BACKUP_DIR}/macros-db"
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

# The listing is taken and checked before anything is deleted, and a failed delete fails the item. Only regular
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
# the passkey RP ID and breaks every enrolled passkey. Treat the copy as a secret: it is enough to
# impersonate the node on the tailnet and to serve the Funnel hostname.
#
# The copy is staged in macros-tailscale.new and replaces macros-tailscale only after the checks. A
# copy still owned by root could not be read by a later sync of the target directory, so the item
# checks that everything it staged belongs to this user. The node identity is tailscaled.state; a
# copy without a readable, non-empty one is not a backup. cp -r copies into an existing destination
# as a subdirectory, which would keep a stale state file at the checked path, so a staging directory
# that a killed run left is removed first.
#
# The copy of the run before is never deleted before the new one is in place: it moves to
# macros-tailscale.old, the new copy takes its name, and only then is the old one removed. A failed
# move puts the old copy back, and so does the next run after a kill between the two moves.
root_copy() {
  sudo -n cp -r "$1" "$2" && sudo -n chown -R "$(id -u):$(id -g)" "$2"
}

# A run killed between the copy and the chown leaves a staging directory that belongs to root.
remove_staging() {
  rm -rf -- "$1" 2>/dev/null || sudo -n rm -rf -- "$1"
}

backup_macros_tailscale() {
  local final="${BACKUP_DIR}/macros-tailscale"
  local dest="${final}.new"
  local previous="${final}.old"
  local foreign
  case "${MACROS_DATA_DIR:-}" in
    /*) ;;
    *)
      log "          macros tailscale: set MACROS_DATA_DIR to the absolute path in the stack's .env"
      return 1
      ;;
  esac
  if [ ! -e "${final}" ] && [ -e "${previous}" ]; then
    mv "${previous}" "${final}" || return 1
    log "          macros tailscale: put back the copy that a killed run had set aside"
  fi
  if [ -e "${dest}" ]; then
    remove_staging "${dest}" || return 1
    log "          macros tailscale: removed the staging copy that a killed run left"
  fi
  root_copy "${MACROS_DATA_DIR}/tailscale" "${dest}" || return 1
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
  if [ -e "${previous}" ]; then
    rm -rf -- "${previous}" || return 1
  fi
  if [ -e "${final}" ]; then
    mv "${final}" "${previous}" || return 1
  fi
  if ! mv "${dest}" "${final}"; then
    if [ -e "${previous}" ]; then
      mv "${previous}" "${final}" || log "          macros tailscale: the copy of the run before is in ${previous}"
    fi
    return 1
  fi
  if [ -e "${previous}" ]; then
    rm -rf -- "${previous}" || return 1
  fi
}

main() {
  if [ $# -ne 1 ] || [ -z "$1" ] || [ "${1#-}" != "$1" ]; then
    printf 'usage: MACROS_DATA_DIR=<dir> %s <target-directory>\n' "$0" >&2
    exit 64
  fi
  BACKUP_DIR="$1"
  DATE="$(date +%F)" || exit 1
  DOW="$(date +%u)" || exit 1
  DAILY_KEEP="${DAILY_KEEP:-7}"
  WEEKLY_KEEP="${WEEKLY_KEEP:-4}"
  local keep
  for keep in "${DAILY_KEEP}" "${WEEKLY_KEEP}"; do
    if ! [[ "${keep}" =~ ^[1-9][0-9]{0,3}$ ]]; then
      printf 'DAILY_KEEP and WEEKLY_KEEP must be whole numbers from 1 to 9999\n' >&2
      exit 64
    fi
  done
  mkdir -p "${BACKUP_DIR}" || exit 1

  # One run at a time for the whole target directory, the Tailscale copy included.
  exec 8> "${BACKUP_DIR}/.lock" || exit 1
  if ! flock -w "${MACROS_LOCK_WAIT}" 8; then
    log "ERROR: another run holds ${BACKUP_DIR}/.lock"
    exit 1
  fi

  local failed=0 item
  for item in backup_macros_db backup_macros_tailscale; do
    if "${item}"; then
      log "  ok      ${item}"
    else
      log "  FAILED  ${item}"
      failed=$((failed + 1))
    fi
  done
  if [ "${failed}" -gt 0 ]; then
    log "ERROR: ${failed} item(s) failed"
    exit 1
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  umask 077
  log() { printf '%s  %s\n' "$(date '+%F %H:%M:%S')" "$*"; }
  main "$@"
fi
