#!/usr/bin/env bash
# Builds .build/gpui/Find3r.app: the Rust window, the compiled helper, the icon and an ad hoc signature.
#   HELPER=cmd/helper.bun.ts bash deploy/gpui.sh   # sample data instead of the real helper
#   SERVICE=<program> bash deploy/gpui.sh          # a service that is built already, as deploy/edge-mac.sh does
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/find3r-gpui-target}"

[[ $(uname) == Darwin ]] || { echo "The Mac app builds on macOS only." >&2; exit 1; }
[[ $(bun --version) == 1.5.* ]] || { echo "Bun 1.5 must come first on PATH." >&2; exit 1; }

helper="${HELPER:-app/desktop/main.bun.ts}"
app=.build/gpui/Find3r.app
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
next="$work/Find3r.app/Contents"
mkdir -p "$next/MacOS" "$next/Resources" .build/gpui

# Cargo waits by itself while another build holds the target directory.
cargo build --release --locked --quiet --manifest-path app/desktop/gpui/Cargo.toml --bin find3r-gpui &
window=$!
# Only a release knows to whom it reports: RULES.md, "Reports".
report=$(bun --no-env-file cmd/report.bun.ts)
# Neither the working directory's .env nor its bunfig.toml may reach an installed app.
build_service() {
  if [[ -n ${SERVICE:-} ]]; then
    cp "$SERVICE" "$next/MacOS/find3r-service"
  else
    bun build --compile --aot --minify --keep-names --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
      ${report:+--define "$report"} "$helper" --outfile "$next/MacOS/find3r-service"
  fi
}
build_service >"$work/helper.log" 2>&1 &
service=$!
bun --no-env-file cmd/notice.bun.ts "$([[ -n ${SERVICE:-} ]] && echo edge-mac || echo mac)" "$next/Resources/THIRD-PARTY-NOTICES.txt" >"$work/notice.log" 2>&1 &
notice=$!
set_icon() {
  local icon="$work/Find3r.iconset" size
  mkdir "$icon"
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" deploy/icon.png --out "$icon/icon_${size}x${size}.png"
    sips -z "$((size * 2))" "$((size * 2))" deploy/icon.png --out "$icon/icon_${size}x${size}@2x.png"
  done
  iconutil --convert icns --output "$next/Resources/Find3r.icns" "$icon"
}
set_icon >/dev/null
wait "$service" || { cat "$work/helper.log" >&2; exit 1; }
wait "$window"
wait "$notice" || { cat "$work/notice.log" >&2; exit 1; }
# macOS draws a window by the SDK its app names. For 27, GPUI's sidebar loses its blur and shows the desktop sharply, so
# every Xcode's build names 15.5, the SDK of Xcode 16.4. deploy/mac.sh checks it.
xcrun vtool -set-build-version macos 11.0 15.5 -replace -output "$next/MacOS/Find3r" \
  "$CARGO_TARGET_DIR/release/find3r-gpui" 2>"$work/vtool.log" || { cat "$work/vtool.log" >&2; exit 1; }
chmod 755 "$next/MacOS/Find3r"

version=$(bun --print 'require("./package.json").version')
cat >"$next/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.snco.find3r</string>
  <key>CFBundleName</key><string>Find3r</string>
  <key>CFBundleDisplayName</key><string>Find3r</string>
  <key>CFBundleExecutable</key><string>Find3r</string>
  <key>CFBundleIconFile</key><string>Find3r</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Connect to the S3 server you added on your local network to browse and transfer files.</string>
  <key>NSDesktopFolderUsageDescription</key>
  <string>Read files you choose on your Desktop for upload and save downloads there.</string>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Read files you choose in Documents for upload and save downloads there.</string>
  <key>NSDownloadsFolderUsageDescription</key>
  <string>Save files to Downloads and read files you choose there for upload.</string>
  <key>NSNetworkVolumesUsageDescription</key>
  <string>Read files you choose on network drives for upload and save downloads there.</string>
  <key>NSRemovableVolumesUsageDescription</key>
  <string>Read files you choose on removable drives for upload and save downloads there.</string>
</dict>
</plist>
PLIST
plutil -lint -s "$next/Info.plist"
# Before signing, which seals every resource.
cp LICENSE "$next/Resources/LICENSE"

# Run under the same restrictions as the download, even when no Developer ID is available.
codesign --force --sign - --options runtime --identifier dev.snco.find3r.service "$next/MacOS/find3r-service"
codesign --force --sign - --options runtime --identifier dev.snco.find3r "$work/Find3r.app"
codesign --verify --deep --strict "$work/Find3r.app"

# The packaged helper must answer over stdio, and with frames only.
answer=$(FIND3R_REPORT=false FIND3R_DATA_DIR="$work/data" FIND3R_MASTER_KEY=$(printf '0%.0s' {1..64}) "$next/MacOS/find3r-service" \
  <app/desktop/frame/app-status.in.ndjson 2>"$work/service.log" | head -n 1) || true
[[ $answer == '{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"'* ]] || {
  echo "The packaged helper did not answer: $answer" >&2
  cat "$work/service.log" >&2
  exit 1
}

rm -rf "$app"
mv "$work/Find3r.app" "$app"
echo "$app $(du -sh "$app" | cut -f1)"
