#!/usr/bin/env bash
# Takes one file of about 6 GiB through every kind of transfer, on Garage and on Versity, with the compiled Mac helper.
# Not part of CI. Needs macOS and Docker, about ten minutes, and 55 GB free. Evidence goes to .eval/large/.
# It uses containers, volumes and a folder of its own, removes them in every case, and stops when space runs low.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"
[[ $(uname) == Darwin ]] || { echo "The Mac helper runs on macOS only." >&2; exit 1; }
[[ $(bun --version) == 1.5.* ]] || { echo "Bun 1.5 must come first on PATH." >&2; exit 1; }

start=55000000000
floor=25000000000
free() { df -k . | awk 'NR == 2 { printf "%d", $4 * 1024 }'; }
tidy=(docker compose --file deploy/large.compose.yaml)
if [[ $(docker ps --all --quiet --filter name='^find3r-large-') ]]; then
  echo "Containers named find3r-large-* already exist. Another run may be using them." >&2
  exit 1
fi
if (($(free) < start)); then
  echo "Only $(($(free) / 1000000000)) GB are free. This check starts with 55 GB or more." >&2
  exit 1
fi

id=$(date +%Y%m%d-%H%M%S)
mkdir -p .eval/large
LARGE_WORK=$(mktemp -d)
export LARGE_WORK LARGE_HELPER=$LARGE_WORK/find3r-service LARGE_EVIDENCE=$PWD/.eval/large/$id.ndjson
# Above 6 GiB, and not a whole number of parts.
export LARGE_SIZE=${LARGE_SIZE:-$((6 * 1024 * 1024 * 1024 + 12345))}
stage=
watch=
finish() {
  code=$?
  trap - EXIT
  [[ -z $watch ]] || kill "$watch" 2>/dev/null || true
  [[ -z $stage ]] || kill "$stage" 2>/dev/null || true
  pkill -9 -f "^$LARGE_HELPER" 2>/dev/null || true
  cp "$LARGE_WORK/helper.log" ".eval/large/$id.log" 2>/dev/null || true
  "${tidy[@]}" down --volumes --timeout 1 >/dev/null 2>&1 || true
  if [[ -s $LARGE_WORK/lowest ]]; then
    printf '{"name":"lowest free space","byte":%s}\n' "$(cat "$LARGE_WORK/lowest")" | tee -a "$LARGE_EVIDENCE"
  fi
  rm -rf "$LARGE_WORK"
  exit "$code"
}
trap finish EXIT
trap 'echo "Stopped." >&2; exit 1' INT TERM

free >"$LARGE_WORK/lowest"
(
  while sleep 0.5; do
    now=$(free)
    if ((now < $(cat "$LARGE_WORK/lowest"))); then echo "$now" >"$LARGE_WORK/lowest"; fi
    if ((now < floor)); then
      echo "Less than 25 GB are free." >&2
      kill -TERM $$
      exit
    fi
  done
) &
watch=$!

# The helper of the app, built as deploy/gpui.sh builds it.
bun build --compile --aot --minify --keep-names --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  app/desktop/main.bun.ts --outfile "$LARGE_HELPER" >"$LARGE_WORK/build.log" 2>&1
# In the background and waited for, because a shell handles a signal only between commands.
run() {
  bun --no-env-file cmd/large.bun.ts "$1" &
  stage=$!
  wait "$stage"
  stage=
}

run make
"${tidy[@]}" up --detach garage >/dev/null 2>&1
allow() { docker exec find3r-large-garage /garage key allow --create-bucket GKf1ad3ef1ad3ef1ad3ef1ad3e >/dev/null 2>&1; }
for _ in $(seq 100); do
  if allow; then break; fi
  sleep 0.2
done
allow
run garage
"${tidy[@]}" down --volumes --timeout 1 >/dev/null 2>&1

"${tidy[@]}" up --detach versity >/dev/null 2>&1
run versity
"${tidy[@]}" up --detach garage >/dev/null 2>&1
for _ in $(seq 100); do
  if allow; then break; fi
  sleep 0.2
done
docker exec find3r-large-garage /garage bucket create large >/dev/null 2>&1
docker exec find3r-large-garage /garage bucket allow --read --write --owner large --key GKf1ad3ef1ad3ef1ad3ef1ad3e >/dev/null 2>&1
run cross
echo "Evidence: .eval/large/$id.ndjson"
