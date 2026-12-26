#!/usr/bin/env bash
# Builds .build/edge/Find3r-Edge.app and packs it into .build/release/. It is the app deploy/gpui.sh makes, window and
# all, with the Blood service of edge/service in place of the helper. Then judges what a person unpacks.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$HOME/.local/share/bun-1.5/bin:$PATH"

command -v blood >/dev/null || { echo "Blood must be on PATH." >&2; exit 1; }
# What Blood itself builds for.
export MACOSX_DEPLOYMENT_TARGET=15.0
bun --no-env-file cmd/edge.bun.ts service
SERVICE=.build/edge/find3r-service bash deploy/gpui.sh

export FIND3R_EDGE_VERSION="${FIND3R_EDGE_VERSION:-$(bun --print 'require("./package.json").version')-edge.dev}"
name=$(bun --no-env-file cmd/edge.bun.ts name mac)
app=.build/edge/Find3r-Edge.app
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
next=$work/Find3r-Edge.app
resource=$next/Contents/Resources
mkdir -p .build/release "$work/run"
cp -R .build/gpui/Find3r.app "$next"

icon=$work/Find3r.iconset
mkdir "$icon"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" deploy/edge-icon.png --out "$icon/icon_${size}x${size}.png"
  sips -z "$((size * 2))" "$((size * 2))" deploy/edge-icon.png --out "$icon/icon_${size}x${size}@2x.png"
done >/dev/null
iconutil --convert icns --output "$resource/Find3r.icns" "$icon"

plist=$next/Contents/Info.plist
set_plist() { plutil -replace "$1" -string "$2" "$plist"; }
set_plist CFBundleIdentifier dev.snco.find3r.edge
set_plist CFBundleName "Find3r Edge"
set_plist CFBundleDisplayName "Find3r Edge"
# The two macOS version fields stay numeric. The archive also names its Edge build.
plutil -insert Find3rEdgeVersion -string "$FIND3R_EDGE_VERSION" "$plist"
set_plist LSMinimumSystemVersion "$MACOSX_DEPLOYMENT_TARGET"
plutil -lint -s "$plist"

codesign --force --sign - --options runtime --identifier dev.snco.find3r.edge.service "$next/Contents/MacOS/find3r-service"
codesign --force --sign - --options runtime --identifier dev.snco.find3r.edge "$next"

ditto -c -k --norsrc --noextattr --noqtn --keepParent "$next" "$work/$name"
unzip -q "$work/$name" -d "$work/run"
bash deploy/check-mac.sh "$work/run/Find3r-Edge.app" dev.snco.find3r.edge
bun --no-env-file cmd/edge.bun.ts check mac "$work/run"

rm -rf "$app"
mv "$next" "$app"
mv "$work/$name" .build/release/
echo "$app $(du -sh "$app" | cut -f1), .build/release/$name $(du -h ".build/release/$name" | cut -f1)"
