#!/usr/bin/env bash
# Builds the libraries that `bun cmd/native.bun.ts` fetched into one archive that the service of Edge links. Blood could
# build them itself, but it does so for every test program, and SQLite alone takes a minute.
set -euo pipefail
self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")/../edge/service/native"
case "$(uname -s)" in
  Darwin) host=macos out=libf3vendor.a flag=(-mmacosx-version-min="${MACOSX_DEPLOYMENT_TARGET:-13.0}") ;;
  Linux) host=linux out=libf3vendor.a flag=(-fPIC) ;;
  *) host=windows out=f3vendor.lib flag=() ;;
esac
psa=vendor/tf-psa-crypto-1.1.2
sqlite=vendor/sqlite-autoconf-3550000
source=("$sqlite/sqlite3.c" vendor/utf8proc-2.12.0/utf8proc.c)
for name in psa_crypto psa_crypto_client psa_crypto_driver_wrappers_no_static psa_crypto_random \
  psa_crypto_slot_management psa_util; do source+=("$psa/core/$name.c"); done
for name in aes aesce aesni block_cipher ctr_drbg entropy entropy_poll gcm psa_crypto_aead psa_crypto_cipher \
  psa_crypto_hash psa_crypto_mac psa_crypto_rsa psa_util_internal sha256; do
  source+=("$psa/drivers/builtin/src/$name.c")
done
source+=("$psa/extras/md.c" "$psa/platform/platform.c" "$psa/platform/platform_util.c" "$psa/utilities/constant_time.c")
flag+=(-O2 -I. -DUTF8PROC_STATIC -DSQLITE_THREADSAFE=1 -DSQLITE_DQS=0 -DSQLITE_OMIT_LOAD_EXTENSION
  -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_OMIT_DEPRECATED -DSQLITE_OMIT_SHARED_CACHE)
for name in include drivers/builtin/include core drivers/builtin/src dispatch platform utilities extras; do
  flag+=("-I$psa/$name")
done
lib="vendor/$host/lib"
mark="$(cat "$self" lock.json psa/crypto_config.h 2>/dev/null | cksum) $(${CC:-clang} --version | head -1)"
if [ -f "$lib/$out" ] && [ "$(cat "$lib/.mark" 2>/dev/null)" = "$mark" ]; then
  echo "$lib/$out is there."
  exit 0
fi
object="vendor/$host/object"
rm -rf "$object" "${lib:?}/$out"
mkdir -p "$object" "$lib"
task=()
for one in "${source[@]}"; do
  "${CC:-clang}" "${flag[@]}" -c "$one" -o "$object/$(basename "$one" .c).o" &
  task+=($!)
done
for one in "${task[@]}"; do wait "$one"; done
if [ "$host" = windows ]; then "${AR:-llvm-ar}" rcs "$lib/$out" "$object"/*.o; else "${AR:-ar}" rcs "$lib/$out" "$object"/*.o; fi
rm -rf "$object"
echo "$mark" >"$lib/.mark"
echo "Built $lib/$out."
