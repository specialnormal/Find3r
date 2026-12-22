#!/usr/bin/env bash
# Starts deploy/compose.yaml on a spare port and uses its page in WebKit, against the servers of
# deploy/remote.compose.yaml, which must be running. Needs the image find3r:local. Pictures go to .eval/smoke/.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"

if [[ $(docker ps --all --quiet --filter name='^find3r-app$') ]]; then
  echo "A container named find3r-app already exists. It is yours, so this check leaves it alone." >&2
  exit 1
fi
port=$(bun --print 'const server = Bun.serve({ port: 0, fetch: () => new Response() }); const { port } = server; server.stop(true); port')
FIND3R_PASSWORD=$(openssl rand -hex 16)
export FIND3R_PASSWORD FIND3R_BIND=127.0.0.1:$port TZ=Asia/Bangkok
export PAGE_URL=http://127.0.0.1:$port PAGE_PASSWORD=$FIND3R_PASSWORD PAGE_OUT=$PWD/.eval/smoke
# Another project name, so the volume is not the one a person uses.
app=(docker compose --project-name find3r-check --file deploy/compose.yaml)
finish() {
  code=$?
  "${app[@]}" logs --no-color >.eval/smoke/page.log 2>&1 || true
  "${app[@]}" down --volumes --timeout 2 >/dev/null 2>&1 || true
  exit "$code"
}
trap finish EXIT
mkdir -p .eval/smoke
rm -f .eval/smoke/page-*.png
"${app[@]}" up --detach --no-build --wait >/dev/null 2>&1
docker network connect find3r-remote find3r-app
bun --no-env-file cmd/page.bun.ts
