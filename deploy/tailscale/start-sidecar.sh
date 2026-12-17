#!/bin/sh
# Entrypoint of the Tailscale sidecar (compose.yaml). It runs on every start, including
# `up --no-deps` and restarts by Docker, so the exposure check cannot be skipped:
#
#   start-sidecar.sh serve [--check]
#
# MACROS_EXPOSURE must be exactly "tailnet" or "funnel"; unset or empty means tailnet. The selected
# Serve config must exist. The script exports TS_SERVE_CONFIG itself and then runs containerboot, the
# image's own command. With --check it stops after the checks (the exposure-check service). Any
# failure exits non-zero before containerboot runs.
#
# A node with no state needs TS_AUTHKEY to join the tailnet. Without one, containerboot would wait for
# an interactive login, so the script refuses to start. A node that has its state needs no key.
#
# MACROS_SERVE_CONFIG_DIR and MACROS_CONTAINERBOOT exist for the tests only.
set -eu

fail() {
  echo "start-sidecar: $*" >&2
  exit 1
}

prefix="${1:-}"
case "${prefix}" in
  serve) ;;
  *) fail "unknown layout '${prefix}'; use serve" ;;
esac

exposure="${MACROS_EXPOSURE:-tailnet}"
case "${exposure}" in
  tailnet | funnel) ;;
  *) fail "refusing MACROS_EXPOSURE='${exposure}'; use tailnet or funnel" ;;
esac

config="${MACROS_SERVE_CONFIG_DIR:-/config}/${prefix}-${exposure}.json"
[ -f "${config}" ] || fail "serve config ${config} is missing"

echo "start-sidecar: exposure ${exposure}, ${config}"
[ "${2:-}" = "--check" ] && exit 0

state="${TS_STATE_DIR:-/var/lib/tailscale}/tailscaled.state"
if [ -z "${TS_AUTHKEY:-}" ] && [ ! -s "${state}" ]; then
  fail "no TS_AUTHKEY and no node state in ${state}; set TS_AUTHKEY for the first start"
fi

export TS_SERVE_CONFIG="${config}"
exec "${MACROS_CONTAINERBOOT:-/usr/local/bin/containerboot}"
