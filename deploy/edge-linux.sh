#!/usr/bin/env bash
# Builds Find3r Edge for Linux on x86-64 and packs it into .build/release/. It runs where the C library is as new as the
# one it was built with, so edge.yml builds on the oldest Ubuntu that GitHub has. Then judges what a person unpacks.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/find3r-gpui-target}"

[[ $(uname -sm) == "Linux x86_64" ]] || { echo "This builds on Linux x86-64 only." >&2; exit 1; }
command -v blood >/dev/null || { echo "Blood must be on PATH." >&2; exit 1; }

name=$(bun --no-env-file cmd/edge.bun.ts name linux)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
next=$work/find3r-edge
mkdir -p .build/release .build/edge "$work/run" "$next"

# The notices quote what this fetches.
bun --no-env-file cmd/native.bun.ts
cargo build --release --locked --quiet --manifest-path app/desktop/gpui/Cargo.toml --bin find3r-gpui &
window=$!
bun --no-env-file cmd/notice.bun.ts edge-linux "$work/notice.txt" >"$work/notice.log" 2>&1 &
notice=$!
bun --no-env-file cmd/edge.bun.ts service
wait "$window"
wait "$notice" || { cat "$work/notice.log" >&2; exit 1; }

install -m 755 "$CARGO_TARGET_DIR/release/find3r-gpui" "$next/find3r-edge"
install -m 755 .build/edge/find3r-service "$next/find3r-service"
install -m 755 deploy/edge-install.sh "$next/install.sh"
install -m 644 LICENSE "$next/LICENSE"
install -m 644 "$work/notice.txt" "$next/THIRD-PARTY-NOTICES.txt"
install -m 644 deploy/edge-icon-512.png "$next/find3r-edge.png"

tar -C "$work" --owner=0 --group=0 -czf "$work/$name" find3r-edge
tar -C "$work/run" -xzf "$work/$name"
# A library that a desktop does not have would keep the window from opening.
if ldd "$work/run/find3r-edge/find3r-edge" "$work/run/find3r-edge/find3r-service" | grep "not found"; then exit 1; fi
bun --no-env-file cmd/edge.bun.ts check linux "$work/run"

rm -rf .build/edge/find3r-edge
mv "$work/run/find3r-edge" .build/edge/
mv "$work/$name" .build/release/
echo ".build/edge/find3r-edge $(du -sh .build/edge/find3r-edge | cut -f1), .build/release/$name $(du -h ".build/release/$name" | cut -f1)"
