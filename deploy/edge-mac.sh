#!/usr/bin/env bash
# Builds .build/edge/Find3r-Edge.app and packs it into .build/release/. It is the app deploy/gpui.sh makes, window and
# all, with the Blood service of edge/service between the window and the helper. Then checks what a person unpacks.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$HOME/.local/share/bun-1.5/bin:$PATH"

command -v blood >/dev/null || { echo "Blood must be on PATH." >&2; exit 1; }
bash deploy/gpui.sh

version="${FIND3R_EDGE_VERSION:-$(bun --print 'require("./package.json").version')-edge.dev}"
name=Find3r-Edge-$version-macos-$(uname -m).zip
app=.build/edge/Find3r-Edge.app
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
next=$work/Find3r-Edge.app
resource=$next/Contents/Resources
mkdir -p .build/edge .build/release "$work/run"
cp -R .build/gpui/Find3r.app "$next"

# The window starts `find3r-service` as ever. That name is now the Blood service, and the helper stands behind it.
mv "$resource/find3r-service" "$resource/find3r-backend"
blood build service.main --release -o "$resource/find3r-service"
chmod 755 "$resource/find3r-service"
printf '\nBLOOD RUNTIME\n\n' >>"$resource/THIRD-PARTY-NOTICES.txt"
cat deploy/notice/blood.txt >>"$resource/THIRD-PARTY-NOTICES.txt"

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
set_plist CFBundleShortVersionString "$version"
set_plist CFBundleVersion "$version"
# What Blood builds for.
set_plist LSMinimumSystemVersion 15.0
plutil -lint -s "$plist"

codesign --force --sign - --identifier dev.snco.find3r.edge.backend "$resource/find3r-backend"
codesign --force --sign - --identifier dev.snco.find3r.edge.service "$resource/find3r-service"
codesign --force --sign - --identifier dev.snco.find3r.edge "$next"

ditto -c -k --norsrc --noextattr --noqtn --keepParent "$next" "$work/$name"
unzip -q "$work/$name" -d "$work/run"
codesign --verify --deep --strict "$work/run/Find3r-Edge.app"
# As unpacked: the service must answer as the helper alone does, and a whole download must pass through it.
unpacked=$work/run/Find3r-Edge.app/Contents/Resources
live=(bunx --bun vitest run --config vitest.live.config.ts)
FIND3R_EDGE=$unpacked "${live[@]}" cmd/edge.bun.test.ts
FIND3R_HELPER=$unpacked/find3r-service "${live[@]}" cmd/helper.bun.test.ts --testNamePattern downloads
# The folder it chooses by itself is the main line's, and the service always names another one.
FIND3R_HELPER=$unpacked/find3r-backend "${live[@]}" cmd/helper.bun.test.ts

rm -rf "$app"
mv "$next" "$app"
mv "$work/$name" .build/release/
(cd .build/release && shasum -a 256 "$name" >SHA256SUMS)
echo "$app $(du -sh "$app" | cut -f1), .build/release/$name $(du -h ".build/release/$name" | cut -f1)"
