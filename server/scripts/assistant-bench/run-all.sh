#!/bin/sh
# Loads each model on the Mac mini in turn, runs the benchmark against it, then unloads it.
#   sh scripts/assistant-bench/run-all.sh <out-folder> <repeats> <model>...
set -eu
out="$1"
repeats="$2"
shift 2
host="${BENCH_SSH_HOST:-mac-mini}"
base_url="${BENCH_BASE_URL:-http://mac-mini:1234}"
lms='~/.lmstudio/bin/lms'

# BENCH_SSH_HOST=local runs LM Studio on this machine.
remote() {
  if [ "$host" = local ]; then sh -c "$1"; else ssh "$host" "$1"; fi
}

for model in "$@"; do
  echo "[Assistant bench] Loading $model"
  remote "$lms unload --all >/dev/null 2>&1; $lms load '$model' --context-length 16384 --identifier '$model' -y 2>&1 | tr '\r' '\n' | tail -2"
  node scripts/assistant-bench/run.ts --model "$model" --base-url "$base_url" --repeats "$repeats" --out "$out"
done
remote "$lms unload --all >/dev/null 2>&1" || true
node scripts/assistant-bench/report.ts "$out" > "$out/report.md"
echo "[Assistant bench] Report: $out/report.md"
