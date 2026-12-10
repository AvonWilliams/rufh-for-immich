#!/usr/bin/env bash
# Checks the release APK that will be attached to a GitHub release.
#
# This inspects the built artifact, not the Gradle configuration. It is run by rufh-release.yml after the APK is built
# and signed, before the upload, so a packaging or signing drift fails the release instead of shipping.
#
# Usage: rufh-apk-check.sh <apk> [expected-version-code] [sha256-file]
# Run from the repository root. The expected values can be overridden for a deliberate release change.

set -euo pipefail

apk=${1:?usage: rufh-apk-check.sh <apk> [version-code] [sha256-file]}
expected_code=${2:-}
sha_file=${3:-}

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
if [[ -z $expected_code ]]; then
  version=$(sed -n 's/^version: *//p' "$repo_root/mobile/pubspec.yaml" | head -1)
  expected_code=${version##*+}
fi
if [[ ! $expected_code =~ ^[0-9]+$ ]]; then
  echo "FAIL: could not determine the expected version code (got '$expected_code')" >&2
  exit 1
fi

expected_package=${EXPECTED_PACKAGE:-app.alextran.immich.rufh}
expected_cert=${EXPECTED_CERT:-4B0475FF85A383E6F5F339E5BB9B5D67480F763D22527FA4531FCE381AADEB82}
max_bytes=${MAX_BYTES:-209715200} # 200 MiB; the universal APK is about 180 MiB
expected_abis=(arm64-v8a armeabi-v7a x86_64)
expected_libs=(
  libapp.so
  libflutter.so
  libmaplibre.so
  libnative_core_ffi.so
  libdartjni.so
  libsqlite3.so
  libsqlite3_connection_pool.so
  libdatastore_shared_counter.so
  libandroidx.graphics.path.so
)

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

[[ -f $apk ]] || fail "APK not found: $apk"

aapt2=${AAPT2:-}
if [[ -z $aapt2 ]]; then
  aapt2=$(command -v aapt2 || true)
fi
if [[ -z $aapt2 ]]; then
  aapt2=$(find "${ANDROID_HOME:-/opt/android-sdk}" -path '*/build-tools/*/aapt2' -type f 2>/dev/null | sort -V | tail -1)
fi
[[ -n $aapt2 && -x $aapt2 ]] || fail "aapt2 not found; set ANDROID_HOME or AAPT2"

apksigner=${APKSIGNER:-}
if [[ -z $apksigner ]]; then
  apksigner=$(command -v apksigner || true)
fi
if [[ -z $apksigner ]]; then
  apksigner=$(find "${ANDROID_HOME:-/opt/android-sdk}" -path '*/build-tools/*/apksigner' -type f 2>/dev/null | sort -V | tail -1)
fi
[[ -n $apksigner && -x $apksigner ]] || fail "apksigner not found; set ANDROID_HOME or APKSIGNER"

badging=$("$aapt2" dump badging "$apk")
package=$(sed -n "s/^package: name='\([^']*\)'.*/\1/p" <<<"$badging" | head -1)
version_code=$(sed -n "s/^package: .*versionCode='\([0-9]*\)'.*/\1/p" <<<"$badging" | head -1)
native_code=$(sed -n 's/^native-code: //p' <<<"$badging" | head -1)

[[ $package == "$expected_package" ]] || fail "package is '$package', expected '$expected_package'"
[[ $version_code == "$expected_code" ]] || fail "versionCode is '$version_code', expected '$expected_code'"
for abi in "${expected_abis[@]}"; do
  [[ $native_code == *"'$abi'"* ]] || fail "ABI '$abi' is missing (native-code: $native_code)"
done

cert=$("$apksigner" verify --print-certs "$apk" | sed -n 's/.*certificate SHA-256 digest: *\([0-9A-Fa-f:]*\).*/\1/p' | head -1 | tr -d ':' | tr 'a-f' 'A-F')
[[ $cert == "$expected_cert" ]] || fail "signing certificate is '$cert', expected '$expected_cert'"

entries=$(unzip -Z1 "$apk")
for abi in "${expected_abis[@]}"; do
  for lib in "${expected_libs[@]}"; do
    grep -qx "lib/$abi/$lib" <<<"$entries" || fail "missing lib/$abi/$lib"
  done
  grep -q "^lib/$abi/libcronet\..*\.so$" <<<"$entries" || fail "missing lib/$abi/libcronet.*.so"
done

size=$(stat -c %s "$apk")
[[ $size -le $max_bytes ]] || fail "APK is $size bytes, over the $max_bytes-byte ceiling"

digest=$(sha256sum "$apk" | cut -d' ' -f1)
if [[ -n $sha_file ]]; then
  [[ -f $sha_file ]] || fail "checksum file not found: $sha_file"
  recorded=$(cut -d' ' -f1 "$sha_file")
  [[ $recorded == "$digest" ]] || fail "checksum file has $recorded, APK is $digest"
fi

echo "APK artifact: package=$package versionCode=$version_code abis=${expected_abis[*]} size=$size sha256=$digest"
