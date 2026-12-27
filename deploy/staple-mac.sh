#!/usr/bin/env bash
# Apple account only. The certificate and keychain are gone before preflight starts.
set -euo pipefail
umask 077
fail() { echo "$*" >&2; exit 1; }
[[ ${MAC_TARGET:-} =~ ^[a-f0-9]{64}$ ]] || fail "Missing release commit."
zip=(.build/signed/*.zip)
[[ ${#zip[@]} == 1 && -s ${zip[0]} && ! -L ${zip[0]} ]] || fail "Expected one signed Mac ZIP."
digest=$(shasum -a 256 "${zip[0]}" | awk '{print $1}')
[[ $digest =~ ^[a-f0-9]{64}$ ]] || fail "Cannot identify the signed ZIP."
prefix="$(basename "${zip[0]}" .zip)-$MAC_TARGET-"
filename="$prefix$digest.zip"
uuid='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
legacy=${MAC_SUBMISSION:-}
if [[ -n $legacy ]]; then
  [[ $legacy =~ $uuid ]] || fail "Invalid recovery ID."
  filename=submission.zip
fi
account=(--apple-id "${APPLE_ID:?}" --team-id "${APPLE_TEAM_ID:?}" --password "${APPLE_APP_PASSWORD:?}")
unset APPLE_ID APPLE_APP_PASSWORD
notary() { xcrun notarytool "$@" "${account[@]}" --output-format json; }
verdict() {
  notary info "$1" | jq -er --arg id "$1" 'select((.id | ascii_downcase) == ($id | ascii_downcase)) | .status'
}
code_hash() {
  local hash
  hash=$(codesign -dvvv "$1" 2>&1 | awk -F= '$1 == "CDHash" {print $2}')
  [[ $hash =~ ^[0-9a-f]{40}$ ]] || fail "Missing code directory hash."
  echo "$hash"
}
receipt() {
  [[ $1 =~ $uuid && ${MAC_SIGNED_ID:-} =~ ^[1-9][0-9]*$ ]] || fail "No valid Apple submission or artifact ID."
  echo "Apple submission $1"
  jq -cn --arg id "$1" --arg sha256 "$digest" --arg artifact "$MAC_SIGNED_ID" \
    '{id: $id, sha256: $sha256, artifact: $artifact}' >.build/receipt.json
}

case ${1:-} in
  preflight)
    if [[ -n $legacy ]]; then
      status=$(verdict "$legacy")
      [[ $status == Accepted || $status == "In Progress" ]] || fail "Apple did not accept $legacy."
      echo "Apple submission $legacy is $status"
      exit 0
    fi
    # A failed-job retry may reuse an earlier planner output, even after the first upload reached Apple.
    [[ ${MAC_PLAN_ATTEMPT:?} == "${GITHUB_RUN_ATTEMPT:?}" ]] || fail "Re-run all jobs to refresh the release plan."
    notary history | jq -e --arg prefix "$prefix" \
      '(.history | type == "array") and all(.history[]; (.name | startswith($prefix) | not))' >/dev/null || \
      fail "Cannot rule out an earlier submission for this target."
    echo "$digest" >.build/preflight ;;
  legacy)
    receipt "$legacy" ;;
  submit)
    [[ ${MAC_SIGNED_ID:-} =~ ^[1-9][0-9]*$ ]] || fail "Keep the signed ZIP before submission."
    [[ -z $legacy ]] || fail "This release has an existing Apple request."
    [[ $(cat .build/preflight) == "$digest" ]] || fail "Missing preflight for this ZIP."
    ln "${zip[0]}" ".build/$filename"
    result=$(notary submit ".build/$filename" --no-wait)
    id=$(jq -er '.id' <<<"$result")
    receipt "$id" ;;
  recover)
    # The upload may have succeeded even if its reply never reached the runner.
    id=$(notary history | jq -er --arg name "$filename" \
      '[.history[] | select(.name == $name)] | select(length == 1) | .[0].id') || \
      fail "No unique Apple request for this signed ZIP. Refusing to submit again."
    receipt "$id" ;;
  staple)
    app=${2:?Pass the signed app}
    id=$(jq -er --arg sha "$digest" --arg artifact "${MAC_SIGNED_ID:?}" \
      'select(.sha256 == $sha and .artifact == $artifact) | .id' .build/receipt.json)
    [[ $id =~ $uuid ]] || fail "Invalid Apple submission ID."
    [[ -z $legacy || $id == "$legacy" ]] || fail "Wrong recovery ID."
    echo "Checking Apple submission $id"
    status=$(verdict "$id")
    if [[ $status == "In Progress" ]]; then
      echo "In Progress. Re-run failed jobs after a timeout to resume $id."
      notary wait "$id" --timeout 15m >/dev/null
      status=$(verdict "$id")
    fi
    [[ $status == Accepted ]] || fail "Apple did not accept submission $id."
    notary log "$id" .build/notary.json >/dev/null
    window=$(code_hash "$app")
    helper=$(code_hash "$app/Contents/MacOS/find3r-service")
    # The first release lost its original ZIP. Its pre-recorded request must cover both re-signed programs.
    jq -e --arg id "$id" --arg name "$filename" --arg sha "$digest" --arg legacy "$legacy" \
      --arg window "$window" --arg helper "$helper" '
      (.jobId | ascii_downcase) == ($id | ascii_downcase) and .status == "Accepted" and
      .archiveFilename == $name and ($legacy == $id or (.sha256 | ascii_downcase) == $sha) and
      ([.ticketContents[] | select(.arch == "arm64") | (.cdhash | ascii_downcase)] | unique) ==
        ([$window, $helper] | sort)
    ' .build/notary.json >/dev/null || fail "Apple ticket does not match this archive, app and helper."
    xcrun stapler staple "$app" ;;
  *) fail "Unknown notary action." ;;
esac
