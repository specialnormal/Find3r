#!/usr/bin/env bash
# Check the window that was actually packed. Local builds without release coordinates are still supported.
set -euo pipefail
version=${FIND3R_BUILD_VERSION:?}
line=${FIND3R_BUILD_CHANNEL:?}
case ${1:?} in
  mac)
    # Candidates here carry a local build signature. notarize.yml checks the final Developer ID package.
    folder=.build/gpui/Find3r.app
    [[ $line == main ]] || folder=.build/edge/Find3r-Edge.app
    response=$("$folder/Contents/MacOS/Find3r" --describe-release)
    jq -e --arg channel "$line" --arg version "$version" --arg sha "$FIND3R_BUILD_COMMIT" \
      --argjson sequence "$FIND3R_BUILD_SEQUENCE" \
      '. == {channel:$channel, version:$version, target:"Mac", commit:$sha, sequence:$sequence}' <<<"$response"
    exit
    ;;
  linux) archive=(.build/release/*-"$version"-linux-x64.tar.gz) ;;
  windows) archive=(.build/release/*-"$version"-windows-x64.zip) ;;
  *) exit 1 ;;
esac
[[ ${#archive[@]} == 1 && -s ${archive[0]} ]]
if [[ $1 == windows ]]; then
  FIND3R_TEST_ARCHIVE=$(cygpath -aw "${archive[0]}")
else
  FIND3R_TEST_ARCHIVE="$PWD/${archive[0]}"
fi
export FIND3R_TEST_ARCHIVE FIND3R_TEST_VERSION="$version" FIND3R_TEST_BUILD=true CARGO_PROFILE_TEST_DEBUG=0
cargo test --locked --manifest-path app/desktop/gpui/Cargo.toml --lib unpacked_release -- --ignored
