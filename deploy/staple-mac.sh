#!/usr/bin/env bash
# Submit the signed ZIP. A successful request can carry an Invalid or In Progress verdict.
set -euo pipefail
app=${1:?Pass the signed app}
submission=${2:?Pass the signed submission ZIP}
result=$(xcrun notarytool submit "$submission" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
  --password "$APPLE_APP_PASSWORD" --wait --timeout 45m --output-format json)
unset APPLE_ID APPLE_APP_PASSWORD
echo "$result"
status=$(plutil -extract status raw -expect string - <<<"$result")
[[ $status == Accepted ]] || { echo "Apple did not accept this submission." >&2; exit 1; }
xcrun stapler staple "$app"
