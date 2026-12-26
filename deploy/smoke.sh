#!/usr/bin/env bash
# Runs the real image against two different S3 servers. Evidence goes to .eval/smoke/.
#   SMOKE_IMAGE=find3r:other bash deploy/smoke.sh   # test an image that is already built
# Test servers that are already running are used and left running.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"
[[ $(bun --version) == 1.5.* ]] || { echo "Bun 1.5 must come first on PATH." >&2; exit 1; }

id=$(date +%Y%m%d-%H%M%S)-$$
container=find3r-smoke-$id
remote=(docker compose --file deploy/remote.compose.yaml)
mkdir -p .eval/smoke
export SMOKE_CONTAINER=$container
export SMOKE_IMAGE=${SMOKE_IMAGE:-}
export SMOKE_EVIDENCE=.eval/smoke/$id.json
SMOKE_PASSWORD=$(openssl rand -hex 16)
export SMOKE_PASSWORD
started=

finish() {
  code=$?
  docker logs "$container" >".eval/smoke/$id.log" 2>&1 || true
  docker rm --force --volumes "$container" >/dev/null 2>&1 || true
  if [[ $started ]]; then "${remote[@]}" down --volumes --timeout 1 >/dev/null 2>&1 || true; fi
  exit "$code"
}
trap finish EXIT

# Adapter suites use only local temp storage and an ephemeral server, so they run alongside image build and seeding.
bun run test:live >".eval/smoke/$id.live.log" 2>&1 &
live=$!

if [[ ! $SMOKE_IMAGE ]]; then
  SMOKE_IMAGE=find3r:local
  if [[ ${SMOKE_BUILD_CACHE_FROM:-} || ${SMOKE_BUILD_CACHE_TO:-} ]]; then
    args=(buildx build --file deploy/Dockerfile --tag "$SMOKE_IMAGE" --load)
    if [[ ${SMOKE_BUILD_CACHE_FROM:-} ]]; then
      args+=(--cache-from "type=local,src=$SMOKE_BUILD_CACHE_FROM")
    fi
    if [[ ${SMOKE_BUILD_CACHE_TO:-} ]]; then
      args+=(--cache-to "type=local,dest=$SMOKE_BUILD_CACHE_TO,mode=max")
    fi
    docker "${args[@]}" . >".eval/smoke/$id.build.log" 2>&1 &
  else
    bun run build:docker >".eval/smoke/$id.build.log" 2>&1 &
  fi
  build=$!
fi
if [[ ! $(docker ps --quiet --filter name='^find3r-garage$') ]]; then
  started=1
  "${remote[@]}" up --detach >/dev/null 2>&1
  "${remote[@]}" wait seed >/dev/null || { docker logs find3r-seed >&2; exit 1; }
fi
wait "$live" || { tail -n 40 ".eval/smoke/$id.live.log" >&2; exit 1; }
echo "ok   the .bun adapters pass the shared suites"
if [[ ${build:-} ]]; then wait "$build" || { tail -n 40 ".eval/smoke/$id.build.log" >&2; exit 1; }; fi

# A fixed port, because a random one changes when the container restarts.
port=$(bun --print 'const server = Bun.serve({ port: 0, fetch: () => new Response() }); const { port } = server; server.stop(true); port')
export SMOKE_URL=http://127.0.0.1:$port
FIND3R_PASSWORD=$SMOKE_PASSWORD docker run --detach --name "$container" --network find3r-remote \
  --publish "127.0.0.1:$port:8080" --env FIND3R_PASSWORD --env FIND3R_REPORT=false --env TZ=Asia/Bangkok \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true "$SMOKE_IMAGE" >/dev/null
for part in "JAVASCRIPT PACKAGES" "BUN RUNTIME"; do
  docker exec "$container" grep -qx "$part" /opt/find3r/THIRD-PARTY-NOTICES.txt \
    || { echo "The image has no notices for: $part" >&2; exit 1; }
done
docker exec "$container" test -s /opt/find3r/LICENSE
echo "ok   the image carries the licences"
bun --no-env-file cmd/smoke.bun.ts
