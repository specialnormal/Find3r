#!/usr/bin/env bash
# Packs .build/gpui/Find3r.app, which deploy/gpui.sh made, into .build/release/Find3r-<version>-macos-<arch>.zip and
# checks what a person unpacks: the signature, the licences, the version and an answer from the helper.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"

app=.build/gpui/Find3r.app
[[ -d $app ]] || { echo "Run bun run build:gpui first." >&2; exit 1; }
version=$(bun --print 'require("./package.json").version')
name=Find3r-$version-macos-$(uname -m).zip
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p .build/release "$work/run"

# The signature lies in the files themselves. Extended attributes would unpack as extra files and break the seal.
ditto -c -k --norsrc --noextattr --noqtn --keepParent "$app" "$work/$name"
unzip -q "$work/$name" -d "$work/run"
contents=$work/run/Find3r.app/Contents
codesign --verify --deep --strict "$work/run/Find3r.app"

[[ -s $contents/Resources/LICENSE ]] || { echo "The app has no LICENSE." >&2; exit 1; }
for part in "JAVASCRIPT PACKAGES" "RUST CRATES" "RUST STANDARD LIBRARY" "BUN RUNTIME"; do
  grep -qx "$part" "$contents/Resources/THIRD-PARTY-NOTICES.txt" || { echo "The app has no notices for: $part" >&2; exit 1; }
done

sdk=$(xcrun vtool -show-build "$contents/MacOS/Find3r" | awk '$1 == "sdk" { print $2 }')
[[ $sdk == 15.5 ]] || { echo "The window names SDK $sdk, not 15.5, so its sidebar would lose the blur." >&2; exit 1; }
shown=$(plutil -extract CFBundleShortVersionString raw "$contents/Info.plist")
[[ $shown == "$version" ]] || { echo "The app says $shown, package.json says $version. Build it again." >&2; exit 1; }
answer=$(FIND3R_REPORT=false FIND3R_DATA_DIR="$work/data" FIND3R_MASTER_KEY=$(printf '0%.0s' {1..64}) \
  "$contents/Resources/find3r-service" <app/desktop/frame/app-status.in.ndjson 2>"$work/service.log" | head -n 1) || true
[[ $answer == '{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"'*"\"version\":\"$version\""* ]] || {
  echo "The unpacked helper did not answer with version $version: $answer" >&2
  cat "$work/service.log" >&2
  exit 1
}

mv "$work/$name" .build/release/
echo ".build/release/$name $(du -h ".build/release/$name" | cut -f1)"
