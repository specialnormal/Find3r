#!/usr/bin/env bash
# Plays a script in the real Mac app, against the test servers of deploy/remote.compose.yaml, which must be running.
# The bundle, its helper and the helper's signature are the ones deploy/gpui.sh made. Only the window's binary differs:
# it has the `drive` feature. Pictures and the log go to .eval/gpui/. Leaves no key in the Keychain.
#   APP=.build/edge/Find3r-Edge.app KEYCHAIN_SERVICE=homelab.find3r.edge bash deploy/drive.sh   # the Edge app
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/find3r-gpui-target}"

app="${APP:-.build/gpui/Find3r.app}"
item=(-s "${KEYCHAIN_SERVICE:-homelab.find3r}" -a master-key)
if security find-generic-password "${item[@]}" >/dev/null 2>&1; then
  echo "The Keychain already holds a Find3r key. This check would use it, so it stops here." >&2
  exit 1
fi
[[ -d $app ]] || { echo "Build $app first." >&2; exit 1; }

out=$PWD/.eval/gpui
work=$(mktemp -d)
mkdir -p "$out" "$work/data"
rm -f "$out"/*.png "$out/drive.log"
finish() {
  pkill -f "$work/Find3r.app/" 2>/dev/null || true
  security delete-generic-password "${item[@]}" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap finish EXIT

cargo build --release --locked --quiet --features drive --manifest-path app/desktop/gpui/Cargo.toml --bin find3r-gpui \
  --target-dir "$CARGO_TARGET_DIR/drive"
cp -R "$app" "$work/Find3r.app"
cp "$CARGO_TARGET_DIR/drive/release/find3r-gpui" "$work/Find3r.app/Contents/MacOS/Find3r"
codesign --force --sign - --identifier "$(plutil -extract CFBundleIdentifier raw "$work/Find3r.app/Contents/Info.plist")" "$work/Find3r.app" 2>/dev/null

run=drive-$(date +%H%M%S)
bun cmd/drive.bun.ts seed "$run" "$out" >"$work/script"
chmod 600 "$work/script"
open -W -n --env FIND3R_DATA_DIR="$work/data" --env FIND3R_DRIVE="$work/script" \
  --stdout "$out/drive.log" --stderr "$work/error.log" "$work/Find3r.app"
cat "$out/drive.log"
cat "$work/error.log" >&2
grep -q '^drive: finished$' "$out/drive.log"
bun cmd/drive.bun.ts verify "$run" "$out"

security find-generic-password "${item[@]}" >/dev/null 2>&1 || { echo "No key reached the Keychain." >&2; exit 1; }
[[ ! -e $work/data/master.key ]] || { echo "A key file lies beside the data." >&2; exit 1; }
grep -q keychain "$work/data/vault.json"
if grep -rq -e find3r-local-test-secret -e f1ad3e00f1ad3e00 "$work/data" "$out/drive.log" "$work/error.log"; then
  echo "A secret was written in the clear." >&2
  exit 1
fi
echo "The key is in the Keychain, and no secret is in the data directory or the log."
