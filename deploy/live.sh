#!/usr/bin/env bash
# Checks Find3r against real accounts at Amazon S3 and Cloudflare R2, about a minute each. Not part of CI.
#   FIND3R_LIVE_AWS=~/aws.txt FIND3R_LIVE_R2=~/r2.txt bash deploy/live.sh   # or one of them
# Each file belongs to you alone (chmod 600) and has these lines; session_token is optional:
#   endpoint=https://s3.eu-west-1.amazonaws.com
#   region=eu-west-1
#   bucket=an-existing-bucket-that-never-had-versioning
#   access_key_id=...
#   secret_access_key=...
# The endpoint has no path. Cloudflare's dashboard shows the bucket behind it, which has to go. For R2 it is
# https://<account>.r2.cloudflarestorage.com, or <account>.eu.r2.cloudflarestorage.com with a jurisdiction.
# The key needs s3:ListBucket, s3:ListBucketMultipartUploads and s3:GetBucketVersioning on the bucket, and
# s3:GetObject, s3:PutObject, s3:DeleteObject, s3:AbortMultipartUpload and s3:ListMultipartUploadParts below
# find3r-live-*/. Without the first three it stops before it writes, because it could not prove that it left nothing
# behind. Only R2 may refuse s3:GetBucketVersioning, since it has no versions. Each run works below a new random
# prefix, touches nothing outside it, and removes what it made, also after a failure or Ctrl+C. No value from the
# files is printed, logged or saved. The result goes to .eval/live/.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/share/bun-1.5/bin:$PATH"
[[ $(bun --version) == 1.5.* ]] || { echo "Bun 1.5 must come first on PATH." >&2; exit 1; }

mkdir -p .eval/live
LIVE_EVIDENCE=$PWD/.eval/live/$(date +%Y%m%d-%H%M%S)-$$.txt
export LIVE_EVIDENCE
exec bun --no-env-file cmd/live.bun.ts
