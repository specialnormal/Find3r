#!/usr/bin/env bash
# Takes one file of about 6 GiB through every kind of transfer, on Garage and on Versity, with the compiled Mac helper.
# Not part of CI. Needs macOS and Docker, about ten minutes, 55 GB free on the Mac and 45 GB free inside Docker.
# Evidence goes to .eval/large/. Each run has a Compose project and a work folder of its own, removes them in every case,
# says so when something is left, and stops when space runs low on either side.
#   LARGE_SIZE   another size in bytes. Up to 5 GB, copies inside one server are single requests and are not interrupted.
#   LARGE_SERVICE  a built service to try instead, such as that of Edge. With one it also runs on Linux.
#   LARGE_FLOOR  the free bytes to keep on both sides, 25 GB by default.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"
[[ $(uname) == Darwin || -n ${LARGE_SERVICE:-} ]] || { echo "The Mac helper runs on macOS only." >&2; exit 1; }
[[ $(bun --version) == 1.5.* ]] || { echo "Bun 1.5 must come first on PATH." >&2; exit 1; }

# Above 6 GiB, and not a whole number of parts.
export LARGE_SIZE=${LARGE_SIZE:-$((6 * 1024 * 1024 * 1024 + 12345))}
floor=${LARGE_FLOOR:-25000000000}
[[ $LARGE_SIZE =~ ^[0-9]+$ && $floor =~ ^[0-9]+$ ]] || { echo "LARGE_SIZE and LARGE_FLOOR are numbers of bytes." >&2; exit 1; }
# What a run took at most, as a multiple of the file. On the Mac that includes the disk of Docker.
mac_start=$((floor + LARGE_SIZE * 14 / 3))
docker_start=$((floor + LARGE_SIZE * 3))

id=$(date +%Y%m%d-%H%M%S)-$(openssl rand -hex 4)
project=find3r-large-$id
compose=(docker compose --project-name "$project" --file deploy/large.compose.yaml)
mkdir -p .eval/large
LARGE_WORK=
stage=
watch=

stop() {
  [[ -n $1 ]] || return 0
  kill "$1" 2>/dev/null || true
  for _ in $(seq 100); do
    kill -0 "$1" 2>/dev/null || break
    sleep 0.1
  done
  kill -9 "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}
# Everything Docker still has under the name of this run. Fails when Docker does not answer.
remains() {
  local mine=label=com.docker.compose.project=$project
  docker ps --all --filter "$mine" --format 'container {{.Names}}' &&
    docker volume ls --filter "$mine" --format 'volume {{.Name}}' &&
    docker network ls --filter "$mine" --format 'network {{.Name}}'
}
# Every step runs, whatever fails before it. The first failure of the run decides the exit code.
finish() {
  code=$?
  set +e
  trap - EXIT
  trap '' HUP INT TERM PIPE
  stop "$watch"
  stop "$stage"
  if [[ -n $LARGE_WORK ]]; then
    pkill -9 -f "^$LARGE_HELPER" 2>/dev/null || true
    cp "$LARGE_WORK/helper.log" ".eval/large/$id.log" 2>/dev/null || true
    if [[ -s $LARGE_WORK/lowest ]]; then
      read -r mac inside <"$LARGE_WORK/lowest"
      printf '{"name":"lowest free space","macByte":%s,"dockerByte":%s}\n' "$mac" "$inside" | tee -a "$LARGE_EVIDENCE" || {
        echo "The evidence could not be written." >&2
        ((code != 0)) || code=1
      }
    fi
  fi
  "${compose[@]}" down --volumes --remove-orphans --timeout 1 >/dev/null 2>&1 || true
  [[ -z $LARGE_WORK ]] || rm -rf "$LARGE_WORK" || true
  left=$(remains 2>/dev/null) || left+=$'\nperhaps more, because Docker does not answer'
  [[ -z $LARGE_WORK || ! -e $LARGE_WORK ]] || left+=$'\n'"folder $LARGE_WORK"
  if [[ -n $left ]]; then
    printf 'The clean-up failed. Of project %s there is still:\n%s\n' "$project" "$left" >&2
    ((code != 0)) || code=1
  fi
  exit "$code"
}
trap finish EXIT
trap 'echo "Stopped." >&2; exit 1' HUP INT TERM

LARGE_WORK=$(mktemp -d)
export LARGE_WORK LARGE_HELPER=$LARGE_WORK/find3r-service LARGE_EVIDENCE=$PWD/.eval/large/$id.ndjson

"${compose[@]}" up --detach space >"$LARGE_WORK/compose.log" 2>&1 || { cat "$LARGE_WORK/compose.log" >&2; exit 1; }
space=$("${compose[@]}" ps --quiet space)
# Free bytes where the work folder is, and where Docker keeps its volumes. Fails unless both are numbers.
free() {
  local mac inside
  mac=$(df -Pk "$LARGE_WORK" | awk 'NR == 2 { printf "%.0f", $4 * 1024 }') || return 1
  inside=$(docker exec "$space" df -Pk /space 2>/dev/null | awk 'NR == 2 { printf "%.0f", $4 * 1024 }') || return 1
  [[ $mac =~ ^[0-9]+$ && $inside =~ ^[0-9]+$ ]] || return 1
  echo "$mac $inside"
}
gigabyte() { echo "$(($1 / 1000000000)) GB"; }

now=$(free) || { echo "The free space cannot be measured." >&2; exit 1; }
read -r mac inside <<<"$now"
if ((mac < mac_start || inside < docker_start)); then
  echo "$(gigabyte "$mac") are free on the Mac and $(gigabyte "$inside") inside Docker." \
    "This check starts with $(gigabyte $mac_start) and $(gigabyte $docker_start)." >&2
  exit 1
fi
echo "$now" >"$LARGE_WORK/lowest"
(
  trap - EXIT INT TERM
  low_mac=$mac
  low_inside=$inside
  while sleep 0.5; do
    if ! now=$(free); then
      echo "The free space can no longer be measured." >&2
      kill -TERM $$
      exit
    fi
    read -r mac inside <<<"$now"
    if ((mac < low_mac)); then low_mac=$mac; fi
    if ((inside < low_inside)); then low_inside=$inside; fi
    echo "$low_mac $low_inside" >"$LARGE_WORK/lowest"
    if ((mac < floor || inside < floor)); then
      echo "Space runs low: $(gigabyte "$mac") on the Mac, $(gigabyte "$inside") inside Docker." >&2
      kill -TERM $$
      exit
    fi
  done
) &
watch=$!

# In the background and waited for, because a shell handles a signal only between commands.
run() {
  "$@" &
  stage=$!
  wait "$stage"
  stage=
}
step() { run bun --no-env-file cmd/large.bun.ts "$1"; }
quiet() { "$@" >>"$LARGE_WORK/compose.log" 2>&1 || { tail -n 3 "$LARGE_WORK/compose.log" >&2; return 1; }; }
address() { echo "http://$("${compose[@]}" port "$1" "$2")"; }

# The helper of the app, built as deploy/gpui.sh builds it.
if [[ -n ${LARGE_SERVICE:-} ]]; then
  cp "$LARGE_SERVICE" "$LARGE_HELPER"
else
  run bun build --compile --aot --minify --keep-names --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    app/desktop/main.bun.ts --outfile "$LARGE_HELPER" >"$LARGE_WORK/build.log" 2>&1
fi

key=GKf1ad3ef1ad3ef1ad3ef1ad3e
garage() { quiet "${compose[@]}" exec --no-TTY garage /garage "$@"; }
start_garage() {
  quiet "${compose[@]}" up --detach garage
  for _ in $(seq 100); do
    if garage key allow --create-bucket $key 2>/dev/null; then break; fi
    sleep 0.2
  done
  garage key allow --create-bucket $key
  LARGE_GARAGE=$(address garage 3900)
  export LARGE_GARAGE
}

step make
start_garage
step garage
quiet "${compose[@]}" rm --stop --force garage
quiet docker volume rm "${project}_garage"

quiet "${compose[@]}" up --detach versity
LARGE_VERSITY=$(address versity 7070)
export LARGE_VERSITY
step versity
start_garage
garage bucket create large
garage bucket allow --read --write --owner large --key $key
step cross
echo "Evidence: .eval/large/$id.ndjson"
