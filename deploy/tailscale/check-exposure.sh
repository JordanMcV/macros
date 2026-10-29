#!/bin/sh
# Runs as the one-shot exposure-check service before the sidecar starts (compose.yaml). Only the
# exact values "tailnet" (the default) and "funnel" pass; anything else stops the deploy, so a typo
# never exposes the node.
case "${MACROS_EXPOSURE:-}" in
  tailnet | funnel)
    echo "exposure: ${MACROS_EXPOSURE}"
    ;;
  *)
    echo "exposure: refusing MACROS_EXPOSURE='${MACROS_EXPOSURE:-}'; use tailnet or funnel" >&2
    exit 1
    ;;
esac
