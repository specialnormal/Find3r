#!/usr/bin/env bash
# Only "sign" imports the certificate. Only "verify" may start the helper and window.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

fail() { echo "$*" >&2; exit 1; }
case ${GITHUB_REF:-} in
  refs/heads/main) product=Find3r; id=dev.snco.find3r ;;
  refs/heads/edge) product=Find3r-Edge; id=dev.snco.find3r.edge ;;
  *) fail "Only main and edge release Mac apps." ;;
esac
[[ ${APPLE_TEAM_ID:-} =~ ^[A-Z0-9]{10}$ ]] || fail "Set APPLE_TEAM_ID on mac-release."
case ${1:-} in
  sign)
    : "${APPLE_CERTIFICATE:?Set APPLE_CERTIFICATE on mac-release.}"
    : "${APPLE_CERTIFICATE_PASSWORD:?Set APPLE_CERTIFICATE_PASSWORD on mac-release.}"
    folder=.build/candidate ;;
  staple) folder=.build/signed ;;
  verify) folder=.build/stapled ;;
  *) fail "Usage: bash deploy/notarize.sh sign|staple|verify" ;;
esac

archive=("$folder"/*.zip)
[[ ${#archive[@]} == 1 && -s ${archive[0]} ]] || fail "Expected one Mac ZIP in $folder."
name=${archive[0]##*/}
if [[ $1 == sign && -n ${MAC_SUBMISSION:-} ]]; then
  hash=$(shasum -a 256 "${archive[0]}" | awk '{print $1}')
  [[ $hash == "${MAC_CANDIDATE_HASH:?}" ]] || fail "Wrong original Mac candidate."
fi
work=$(mktemp -d)
keychain="$work/sign.keychain-db"
cleanup() {
  if [[ -f $keychain ]]; then security delete-keychain "$keychain" || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
app="$work/unpacked/$product.app"
ditto -x -k "${archive[0]}" "$work/unpacked"
shopt -s dotglob nullglob
entries=("$work/unpacked"/*)
[[ ${#entries[@]} == 1 && -d $app && ! -L $app ]] || fail "Expected just $product.app in the Mac ZIP."
version=$(plutil -extract version raw package.json)
label=$version
if [[ $product == Find3r-Edge ]]; then
  label=$(plutil -extract Find3rEdgeVersion raw "$app/Contents/Info.plist")
fi
[[ $name == "$product-$label-macos-arm64.zip" ]] || fail "The Mac archive does not match its bundle."

pack() { ditto -c -k --norsrc --noextattr --noqtn --keepParent "$app" "$1"; }
if [[ $1 == staple ]]; then
  bash deploy/check-mac.sh "$app" "$id" "$APPLE_TEAM_ID"
  bash deploy/staple-mac.sh staple "$app"
  mkdir .build/stapled
  pack ".build/stapled/$name"
  exit 0
fi

if [[ $1 == verify ]]; then
  bash deploy/check-mac.sh "$app" "$id" "$APPLE_TEAM_ID"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose=4 "$app"
  syspolicy_check distribution "$app"
  # Apple's ticket must survive the final ZIP, and the helper must still work after signing.
  answer=$(FIND3R_REPORT=false FIND3R_DATA_DIR="$work/data" FIND3R_MASTER_KEY=$(printf '0%.0s' {1..64}) \
    "$app/Contents/MacOS/find3r-service" <app/desktop/frame/app-status.in.ndjson)
  [[ $answer == '{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success"'*"\"version\":\"$version\""* ]] || \
    fail "The signed helper did not answer with version $version."
  # Exercise the same copy that Restart launches. A silent exit must never promote a ZIP.
  [[ ${MAC_TARGET:-} =~ ^[a-f0-9]{64}$ && ${MAC_SEQUENCE:-} =~ ^[1-9][0-9]*$ ]] || \
    fail "Missing Mac release coordinates."
  runner=$(FIND3R_REPORT=false FIND3R_UPDATE_CHECK=false FIND3R_DATA_DIR="$work/data" \
    "$app/Contents/MacOS/Find3r" --check-runner) || fail "The signed Mac installer did not start."
  jq -es --arg channel "${GITHUB_REF#refs/heads/}" --arg version "$label" \
    --arg commit "$MAC_TARGET" --argjson sequence "$MAC_SEQUENCE" \
    '. == [{channel:$channel, version:$version, target:"Mac", commit:$commit, sequence:$sequence}]' \
    <<<"$runner" >/dev/null || fail "The signed Mac installer did not identify the release."
  mkdir .build/verified
  mv "${archive[0]}" ".build/verified/$name"
  exit 0
fi

bash deploy/check-mac.sh "$app" "$id"

# Keep the private key out of the login keychain. Use one identity, scoped to this signing run.
password=$(openssl rand -hex 32)
security create-keychain -p "$password" "$keychain"
security unlock-keychain -p "$password" "$keychain"
printf '%s' "$APPLE_CERTIFICATE" | base64 -D >"$work/developer.p12"
security import "$work/developer.p12" -k "$keychain" -f pkcs12 -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD
rm "$work/developer.p12"
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null
identity=$(security find-identity -v -p codesigning "$keychain" |
  awk -v team="($APPLE_TEAM_ID)\"" '$3 == "\"Developer" && $4 == "ID" && $5 == "Application:" && $NF == team {print $2}')
[[ $identity =~ ^[A-Fa-f0-9]{40}$ ]] || fail "Expected one valid Developer ID Application identity for this team."
sign() {
  codesign --force --keychain "$keychain" --sign "$identity" --identifier "$1" --options runtime --timestamp "$2"
}
sign "$id.service" "$app/Contents/MacOS/find3r-service"
sign "$id" "$app"
security delete-keychain "$keychain"
bash deploy/check-mac.sh "$app" "$id" "$APPLE_TEAM_ID"

mkdir .build/signed
pack ".build/signed/$name"
