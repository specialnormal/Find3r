#!/usr/bin/env bash
# Check the app a download actually yields. A third argument pins the Developer ID team for distribution.
set -euo pipefail
cd "$(dirname "$0")/.."

app=${1:?Pass the unpacked .app}
id=${2:?Pass the expected bundle identifier}
contents="$app/Contents"
plist="$contents/Info.plist"
helper="$contents/MacOS/find3r-service"
# A valid signature by itself also allows an extra program. Check the complete bundle before re-signing it.
shopt -s nullglob dotglob
check_folder() {
  local folder=$1 name
  shift
  local entries=("$folder"/*)
  [[ -d $folder && ! -L $folder && ${#entries[@]} == "$#" ]] || { echo "Unexpected contents of $folder." >&2; exit 1; }
  for name in "$@"; do
    [[ $name == */ ]] && continue # Each subfolder has its own check below.
    [[ -f $folder/$name && -s $folder/$name && ! -L $folder/$name ]] || { echo "Invalid $folder/$name." >&2; exit 1; }
  done
}
check_folder "$app" Contents/
items=(Info.plist MacOS/ Resources/ _CodeSignature/)
if [[ $# == 3 && -f $contents/CodeResources ]]; then items+=(CodeResources); fi
check_folder "$contents" "${items[@]}"
check_folder "$contents/_CodeSignature" CodeResources
check_folder "$contents/Resources" LICENSE THIRD-PARTY-NOTICES.txt Find3r.icns
check_folder "$contents/MacOS" Find3r find3r-service
for binary in "$contents/MacOS/Find3r" "$helper"; do
  [[ -x $binary && $(lipo -archs "$binary") == arm64 ]] || { echo "Expected an arm64 executable at $binary." >&2; exit 1; }
done
[[ $(plutil -extract CFBundleIdentifier raw "$plist") == "$id" ]] || { echo "Wrong app identifier." >&2; exit 1; }
version=$(plutil -extract version raw package.json)
for field in CFBundleShortVersionString CFBundleVersion; do
  [[ $(plutil -extract "$field" raw "$plist") == "$version" ]] || { echo "$field must be $version." >&2; exit 1; }
done
sdk=$(xcrun vtool -show-build "$contents/MacOS/Find3r" | awk '$1 == "sdk" { print $2 }')
[[ $sdk == 15.5 ]] || { echo "The window names SDK $sdk, not 15.5, so its sidebar would lose the blur." >&2; exit 1; }
# The user may resume a transfer after a restart, when the picker that granted access is no longer open.
for place in LocalNetwork DesktopFolder DocumentsFolder DownloadsFolder NetworkVolumes RemovableVolumes; do
  purpose=$(plutil -extract "NS${place}UsageDescription" raw -expect string "$plist")
  [[ -n $purpose ]] || { echo "Missing explanation for $place." >&2; exit 1; }
done
codesign --verify --strict --deep "$app"
for program in "$app" "$helper"; do
  expected=$id
  if [[ $program == "$helper" ]]; then expected=$id.service; fi
  detail=$(codesign --display --verbose=4 "$program" 2>&1)
  grep -Fxq "Identifier=$expected" <<<"$detail" || { echo "Wrong identifier for $program." >&2; exit 1; }
  grep -Eq '^CodeDirectory .*flags=.*[(,]runtime[,)]' <<<"$detail" || { echo "$program lacks Hardened Runtime." >&2; exit 1; }
  entitlement=$(codesign --display --entitlements - --xml "$program" 2>/dev/null)
  [[ -z $entitlement ]] || { echo "Unexpected entitlements on $program." >&2; exit 1; }
  if [[ $# == 3 ]]; then
    grep -Fxq "TeamIdentifier=$3" <<<"$detail" || { echo "Wrong signing team for $program." >&2; exit 1; }
    grep -q '^Authority=Developer ID Application: ' <<<"$detail" || { echo "Missing Developer ID on $program." >&2; exit 1; }
    grep -q '^Timestamp=.' <<<"$detail" || { echo "No secure timestamp on $program." >&2; exit 1; }
  fi
done
