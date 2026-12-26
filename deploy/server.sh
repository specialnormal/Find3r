#!/usr/bin/env bash
# Builds .build/release/find3r-server-<version>-linux-<arch>.tar.gz for this machine's processor, then runs what it
# packed. The archive holds one folder: the compiled server, and its web files in web/ beside it.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"

[[ $(uname) == Linux ]] || { echo "The Linux server builds on Linux only." >&2; exit 1; }
[[ $(bun --version) == 1.5.* ]] || { echo "Bun 1.5 must come first on PATH." >&2; exit 1; }
case $(uname -m) in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "No server is built for $(uname -m)." >&2; exit 1 ;;
esac

version=$(bun --print 'require("./package.json").version')
name=find3r-server-$version-linux-$arch
work=$(mktemp -d)
server=
finish() {
  if [[ $server ]]; then kill "$server" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap finish EXIT

mkdir -p "$work/$name" .build/release
bun run build:web
# Only a release knows to whom it reports: RULES.md, "Reports".
report=$(bun --no-env-file cmd/report.bun.ts)
# As in the Docker image, no .env or bunfig.toml of the working directory may reach the server.
bun build --compile --aot --minify --keep-names --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  ${report:+--define "$report"} app/api/main.bun.ts --outfile "$work/$name/find3r-server"
cp -r .build/web "$work/$name/web"
# Beside the folder that is served. The server alone reads it, to tell where in the source the page failed.
cp .build/web.map "$work/$name/web.map"
cp LICENSE "$work/$name/LICENSE"
bun --no-env-file cmd/notice.bun.ts server "$work/$name/THIRD-PARTY-NOTICES.txt"
tar --create --gzip --owner=0 --group=0 --numeric-owner --file "$work/$name.tar.gz" --directory "$work" "$name"

# From another folder, so nothing of this checkout can help it.
mkdir "$work/run" "$work/data"
tar --extract --gzip --file "$work/$name.tar.gz" --directory "$work/run"
[[ -s $work/run/$name/LICENSE ]] || { echo "The archive has no LICENSE." >&2; exit 1; }
for part in "JAVASCRIPT PACKAGES" "BUN RUNTIME"; do
  grep -qx "$part" "$work/run/$name/THIRD-PARTY-NOTICES.txt" || { echo "The archive has no notices for: $part" >&2; exit 1; }
done
port=$(bun --print 'const server = Bun.serve({ port: 0, fetch: () => new Response() }); const { port } = server; server.stop(true); port')
(cd / && FIND3R_DATA_DIR=$work/data FIND3R_PORT=$port FIND3R_REPORT=false exec "$work/run/$name/find3r-server") >"$work/server.log" 2>&1 &
server=$!
get() { curl --silent --show-error --fail --max-time 5 "http://127.0.0.1:$port$1"; }
for _ in $(seq 100); do
  if get /health >/dev/null 2>&1; then break; fi
  sleep 0.1
done
if ! get /health >/dev/null || ! get / >"$work/index.html" || ! get /main.js >"$work/main.js"; then
  echo "The packed server did not answer:" >&2
  cat "$work/server.log" >&2
  exit 1
fi
cmp "$work/index.html" .build/web/index.html
cmp "$work/main.js" .build/web/main.js
for path in /web.map /main.js.map /../web.map; do
  if curl --silent --path-as-is --max-time 5 "http://127.0.0.1:$port$path" | grep -q '"mappings"'; then
    echo "The packed server gives its map away at $path." >&2
    exit 1
  fi
done

mv "$work/$name.tar.gz" .build/release/
echo ".build/release/$name.tar.gz $(du -h ".build/release/$name.tar.gz" | cut -f1)"
