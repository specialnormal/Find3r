#!/usr/bin/env bash
# Builds, signs, and packs Find3r-Edge.app (Blood 0.0.19 native macOS arm64).
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.blood/bin:$PATH"

[[ $(uname) == Darwin ]] || { echo "Find3r-Edge.app builds on macOS only." >&2; exit 1; }
command -v blood >/dev/null 2>&1 || { echo "blood toolchain not found on PATH." >&2; exit 1; }

version="${FIND3R_EDGE_VERSION:-0.3.0-edge.1}"
app_dir=".build/edge/Find3r-Edge.app"
release_dir=".build/release"
zip_name="Find3r-Edge-${version}-macos-arm64.zip"
zip_path="${release_dir}/${zip_name}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

contents="$work/Find3r-Edge.app/Contents"
mkdir -p "$contents/MacOS" "$contents/Resources" .build/edge "$release_dir"

echo "Building desktop.main (--release)..."
blood build desktop.main --release -o "$contents/MacOS/Find3r-Edge"
chmod 755 "$contents/MacOS/Find3r-Edge"

set_icon() {
  local icon="$work/Find3r-Edge.iconset" size
  mkdir -p "$icon"
  [[ -f deploy/edge-icon.png ]] || { echo "deploy/edge-icon.png not found." >&2; exit 1; }
  for size in 16 32 128 256 512; do
    sips -z "$size" "$size" deploy/edge-icon.png --out "$icon/icon_${size}x${size}.png"
    sips -z "$((size * 2))" "$((size * 2))" deploy/edge-icon.png --out "$icon/icon_${size}x${size}@2x.png"
  done
  iconutil --convert icns --output "$contents/Resources/Find3r-Edge.icns" "$icon"
}
set_icon >/dev/null

cat >"$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>dev.snco.find3r.edge</string>
  <key>CFBundleName</key><string>Find3r Edge</string>
  <key>CFBundleDisplayName</key><string>Find3r Edge</string>
  <key>CFBundleExecutable</key><string>Find3r-Edge</string>
  <key>CFBundleIconFile</key><string>Find3r-Edge</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
</dict>
</plist>
PLIST
plutil -lint -s "$contents/Info.plist"

cp LICENSE "$contents/Resources/LICENSE"

codesign --force --sign - --identifier dev.snco.find3r.edge "$work/Find3r-Edge.app"
codesign --verify --deep --strict "$work/Find3r-Edge.app"

rm -rf "$app_dir"
mv "$work/Find3r-Edge.app" "$app_dir"

rm -f "$zip_path"
ditto -c -k --sequesterRsrc --keepParent "$app_dir" "$zip_path"

(
  cd "$release_dir"
  shasum -a 256 "$zip_name" > SHA256SUMS
)

bin_bytes=$(stat -f%z "$app_dir/Contents/MacOS/Find3r-Edge")
zip_bytes=$(stat -f%z "$zip_path")
bin_human=$(du -h "$app_dir/Contents/MacOS/Find3r-Edge" | cut -f1)
zip_human=$(du -h "$zip_path" | cut -f1)

echo "Built:  ${app_dir}"
echo "Binary: ${bin_human} (${bin_bytes} bytes)"
echo "Zip:    ${zip_path} (${zip_human}, ${zip_bytes} bytes)"
echo "SHA256: $(cat "${release_dir}/SHA256SUMS")"
