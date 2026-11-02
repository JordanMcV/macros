#!/usr/bin/env bash
#
# Restore test (plan step 1.15, SDD 15). Restores a macros dump into an isolated compose project,
# migrates it with the production image, checks it, and revokes every restored session and grant.
#
#   deploy/restore-test.sh [dump-file] [--keep]
#
# Without a dump file it takes the newest daily dump from the NAS. --keep leaves the isolated stack
# running for inspection; otherwise it is removed, volume included. Exits 0 on PASS, 1 on FAIL.
# See docs/restore-test.md.

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PROJECT=macros-restore-test
# The project name is pinned on the command line: COMPOSE_PROJECT_NAME in the environment would
# otherwise override the file's name, and "down -v" would then remove the production stack.
COMPOSE=(docker compose --project-name "${PROJECT}" -f "${HERE}/compose.restore-test.yaml")
NAS_DUMPS=/mnt/nas/backups/host/macros-db/daily
# Rows that restore/checks.sql returns. A query that fails or returns fewer rows fails the test.
EXPECTED_CHECKS=6

DUMP=""
KEEP=0
for arg in "$@"; do
  case "${arg}" in
    --keep) KEEP=1 ;;
    -*) printf 'usage: %s [dump-file] [--keep]\n' "$0" >&2; exit 64 ;;
    *) DUMP="${arg}" ;;
  esac
done

log()  { printf '%s  %s\n' "$(date +%H:%M:%S)" "$*"; }
die()  { printf '%s  ERROR: %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }

FAILURES=()
check() {
  local name="$1" ok="$2" detail="$3"
  if [ "${ok}" = "true" ]; then
    log "  ok      ${name} (${detail})"
  else
    log "  FAILED  ${name} (${detail})"
    FAILURES+=("${name}")
  fi
}

psql_at() {
  "${COMPOSE[@]}" exec -T postgres psql -U macros -d macros -v ON_ERROR_STOP=1 -At "$@"
}

# Feeds name|ok|detail lines to check(), and fails the test unless there are exactly $1 of them.
check_rows() {
  local expected="$1" output="$2" count=0 name ok detail
  while IFS='|' read -r name ok detail; do
    [ -n "${name}" ] || continue
    check "${name}" "${ok}" "${detail}"
    count=$((count + 1))
  done <<< "${output}"
  [ "${count}" -eq "${expected}" ] || die "expected ${expected} check rows, got ${count}"
}

# A schema probe answers exactly t or f; anything else, including a failed query, stops the test.
table_exists() {
  local answer
  answer="$(psql_at -c "select to_regclass('public.$1') is not null")" || die "schema query for $1 failed"
  case "${answer}" in
    t) return 0 ;;
    f) return 1 ;;
    *) die "schema query for $1 answered '${answer}'" ;;
  esac
}

count_of() {
  local answer
  answer="$(psql_at -c "$1")" || die "query failed: $1"
  [[ "${answer}" =~ ^[0-9]+$ ]] || die "query answered '${answer}': $1"
  printf '%s' "${answer}"
}

resolved="$("${COMPOSE[@]}" config --format json)" || die "docker compose config failed"
[[ "${resolved}" =~ \"name\":[[:space:]]*\"${PROJECT}\" ]] \
  || die "the compose project does not resolve to ${PROJECT}; refusing to run"

if [ -z "${DUMP}" ]; then
  ls "${NAS_DUMPS}" >/dev/null 2>&1 || true
  DUMP="$(find "${NAS_DUMPS}" -maxdepth 1 -name '*.dump' 2>/dev/null | sort | tail -1)"
  [ -n "${DUMP}" ] || die "no dump given and none found in ${NAS_DUMPS}"
fi
[ -s "${DUMP}" ] || die "${DUMP} is missing or empty"

cleanup() {
  if [ "${KEEP}" = "1" ]; then
    log "kept the stack: ${COMPOSE[*]} down -v   removes it"
  else
    "${COMPOSE[@]}" --profile migrate down -v >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

log "restore test from $(basename "${DUMP}")"
"${COMPOSE[@]}" --profile migrate down -v >/dev/null 2>&1 || true
"${COMPOSE[@]}" up -d --wait postgres >/dev/null

log "checking the archive"
"${COMPOSE[@]}" exec -T postgres pg_restore --list < "${DUMP}" > /dev/null \
  || die "pg_restore cannot read ${DUMP}"

log "restoring"
"${COMPOSE[@]}" exec -T postgres pg_restore -U macros -d macros --no-owner --exit-on-error < "${DUMP}" \
  || die "pg_restore failed"

log "migrating with ${MACROS_IMAGE:-macros:local}"
"${COMPOSE[@]}" --profile migrate run --rm migrate >/dev/null || die "migrations failed on the restored database"

log "checks"
checks="$(psql_at < "${HERE}/restore/checks.sql")" || die "the checks query failed"
check_rows "${EXPECTED_CHECKS}" "${checks}"

# Food references (M2 onward). Each runs only once its tables exist in the restored schema.
if table_exists diary_entries && table_exists foods; then
  missing="$(count_of "select count(*) from diary_entries e where e.food_id is not null and not exists (select 1 from foods f where f.id = e.food_id)")"
  check "diary entries reference existing foods" "$([ "${missing}" = "0" ] && echo true || echo false)" "${missing} dangling"
else
  log "  skip    food references (no diary tables before M2)"
fi
if table_exists food_servings; then
  missing="$(count_of "select count(*) from food_servings s where not exists (select 1 from foods f where f.id = s.food_id)")"
  check "servings reference existing foods" "$([ "${missing}" = "0" ] && echo true || echo false)" "${missing} dangling"
fi

log "revoking restored sessions and grants"
psql_at -q < "${HERE}/restore/revoke-restored-auth.sql" > /dev/null || die "revocation failed"
after="$(psql_at -c "
  select 'no sessions left|' || (count(*) = 0) || '|' || count(*) || ' sessions' from session
  union all
  select 'no active grants left|' || (count(*) = 0) || '|' || count(*) || ' active' from oauth_grants where revoked_at is null
  union all
  select 'no refresh tokens left|' || (count(*) = 0) || '|' || count(*) || ' tokens' from oauth_refresh_token
  union all
  select 'no Health export tokens left|' || (count(*) = 0) || '|' || count(*) || ' live' from health_tokens where revoked_at is null")" \
  || die "the post-revocation query failed"
check_rows 4 "${after}"

if [ ${#FAILURES[@]} -gt 0 ]; then
  printf '\nRESTORE TEST: FAIL (%d): %s\n' "${#FAILURES[@]}" "${FAILURES[*]}"
  exit 1
fi
printf '\nRESTORE TEST: PASS\n'
