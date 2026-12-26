#!/usr/bin/env bash
set -euo pipefail

# Fetch and verify locked macOS Apple Silicon (arm64) vendor binaries for SyRemote:
#  - Official Tailscale v1.106.6 (tailscaled + tailscale CLI, built from pinned Go module tag)
#  - Forked TailRemote macOS arm64 host (TailRemote.app, SHA-256 verified)

TAILSCALE_VERSION="v1.106.6"
TAILREMOTE_VERSION="2.5.0-syremote.2"
TAILREMOTE_URL="https://github.com/xiaoguan521/tailremote/releases/download/v${TAILREMOTE_VERSION}/TailRemote-macos-arm64.zip"
TAILREMOTE_SHA256="a503339626233063539907e476737667a6e8a9126be4ef45aaab3b25ee0ca45c"

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="${ROOT_DIR}/vendor"
TS_DEST="${VENDOR_DIR}/tailscale"
TR_DEST="${VENDOR_DIR}/tailremote"

mkdir -p "$TS_DEST" "$TR_DEST"

echo "=== Building official Tailscale ${TAILSCALE_VERSION} (darwin/arm64) ==="
export GOTOOLCHAIN="${GOTOOLCHAIN:-auto}"
export GOOS=darwin
export GOARCH=arm64

if [[ ! -x "${TS_DEST}/tailscaled" || ! -x "${TS_DEST}/tailscale" ]]; then
  GOBIN="$TS_DEST" go install -trimpath -ldflags="-s -w" \
    "tailscale.com/cmd/tailscaled@${TAILSCALE_VERSION}" \
    "tailscale.com/cmd/tailscale@${TAILSCALE_VERSION}"
  chmod +x "${TS_DEST}/tailscaled" "${TS_DEST}/tailscale"
fi

echo "Verified tailscale binaries:"
ls -lh "${TS_DEST}/tailscaled" "${TS_DEST}/tailscale"

echo "=== Fetching TailRemote v${TAILREMOTE_VERSION} (macos-arm64) ==="
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

ZIP_PATH="${TMP_DIR}/TailRemote-macos-arm64.zip"
curl -fsSL -o "$ZIP_PATH" "$TAILREMOTE_URL"

ACTUAL_SHA="$(shasum -a 256 "$ZIP_PATH" | awk '{print tolower($1)}')"
if [[ "$ACTUAL_SHA" != "$TAILREMOTE_SHA256" ]]; then
  echo "SHA-256 mismatch for TailRemote-macos-arm64.zip!" >&2
  echo "  Expected: ${TAILREMOTE_SHA256}" >&2
  echo "  Actual:   ${ACTUAL_SHA}" >&2
  exit 1
fi
echo "SHA-256 OK (${ACTUAL_SHA:0:12}...)"

rm -rf "${TR_DEST}/TailRemote.app"
ditto -x -k "$ZIP_PATH" "$TR_DEST"

HOST_BIN="${TR_DEST}/TailRemote.app/Contents/MacOS/TailRemote"
if [[ ! -x "$HOST_BIN" ]]; then
  echo "Expected TailRemote binary not found at ${HOST_BIN}" >&2
  exit 1
fi

echo "macOS arm64 vendor binaries ready:"
ls -lh "$HOST_BIN"
