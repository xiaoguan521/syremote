#!/usr/bin/env bash
# Sign an aligned APK only on a trusted release tag. Never log the secrets.
set -euo pipefail
umask 077
: "${ANDROID_KEYSTORE_BASE64:?Missing Android release keystore}"
: "${ANDROID_KEYSTORE_PASSWORD:?Missing keystore password}"
: "${ANDROID_KEY_ALIAS:?Missing signing alias}"
: "${ANDROID_KEY_PASSWORD:?Missing key password}"
input=${1:?Expected unsigned APK}
output=${2:?Expected output APK}
expected=765ced58a691d13750700a5c7af6b42d04afad31178733c165df82f5bef3bbdd
tools=$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)
tmp=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/syremote-sign.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 --decode > "$tmp/release.p12"
unset ANDROID_KEYSTORE_BASE64
"$tools/zipalign" -c 4 "$input"
# Verify from API 23 so apksigner checks the legacy JAR signature as well.
# This does not change the actual minSdk (26) declared in AndroidManifest.xml.
"$tools/apksigner" sign --min-sdk-version 23 --ks "$tmp/release.p12" --ks-type PKCS12 \
  --ks-key-alias "$ANDROID_KEY_ALIAS" --ks-pass env:ANDROID_KEYSTORE_PASSWORD \
  --key-pass env:ANDROID_KEY_PASSWORD --v1-signing-enabled true \
  --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false \
  --out "$tmp/signed.apk" "$input"
unset ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_PASSWORD
"$tools/apksigner" verify --min-sdk-version 23 --verbose --print-certs "$tmp/signed.apk" > "$tmp/check"
grep -E '^(Verifies|Verified using|Number of signers:)|certificate SHA-256 digest:' "$tmp/check"
grep -Fxq "Number of signers: 1" "$tmp/check"
# SDK versions use different signer labels. Require one unique pinned digest.
actual=$(awk '/certificate SHA-256 digest:/ {print $NF}' "$tmp/check" | sort -u)
if [[ "$actual" != "$expected" ]]; then
  echo "Unexpected Android release certificate" >&2
  exit 1
fi
for scheme in 1 2 3; do
  grep -Eq "^Verified using v$scheme scheme .*: true$" "$tmp/check"
done
"$tools/zipalign" -c 4 "$tmp/signed.apk"
mv "$tmp/signed.apk" "$output"
