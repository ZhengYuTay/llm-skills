#!/bin/sh
# Hardened Bun launcher for neon-codemode.
# - Zero remote shell script execution (never `curl | bash`).
# - If Bun is missing, downloads a pinned GitHub Release archive over HTTPS/TLS 1.2+,
#   verifies its hardcoded SHA-256 digest before extraction, and installs only the `bun` binary.
# - Set NEON_CODEMODE_NO_AUTO_INSTALL=1 to disable automatic download completely.
set -eu

BUN_VERSION="1.4.5"

find_bun() {
  if command -v bun >/dev/null 2>&1; then
    command -v bun
    return 0
  fi
  for p in \
    "${BUN_INSTALL:-$HOME/.bun}/bin/bun" \
    "$HOME/.bun/bin/bun" \
    "/opt/homebrew/bin/bun" \
    "/usr/local/bin/bun"; do
    if [ -x "$p" ]; then
      printf '%s\n' "$p"
      return 0
    fi
  done
  return 1
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "[neon-codemode] ERROR: neither sha256sum nor shasum found; refusing unverified download." >&2
    return 1
  fi
}

select_artifact() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Darwin:arm64|Darwin:aarch64)
      ARTIFACT="bun-darwin-aarch64.zip"
      EXPECTED_SHA="b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10"
      ;;
    Darwin:x86_64)
      ARTIFACT="bun-darwin-x64.zip"
      EXPECTED_SHA="a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd"
      ;;
    Linux:aarch64|Linux:arm64)
      ARTIFACT="bun-linux-aarch64.zip"
      EXPECTED_SHA="18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84"
      ;;
    Linux:x86_64)
      if [ -r /proc/cpuinfo ] && ! grep -q -w avx2 /proc/cpuinfo 2>/dev/null; then
        ARTIFACT="bun-linux-x64-baseline.zip"
        EXPECTED_SHA="dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463"
      else
        ARTIFACT="bun-linux-x64.zip"
        EXPECTED_SHA="94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb"
      fi
      ;;
    *)
      echo "[neon-codemode] ERROR: unsupported platform $os/$arch; install bun manually." >&2
      return 1
      ;;
  esac
}

install_pinned_bun() {
  if [ "${NEON_CODEMODE_NO_AUTO_INSTALL:-0}" = "1" ]; then
    echo "[neon-codemode] ERROR: bun not found and NEON_CODEMODE_NO_AUTO_INSTALL=1." >&2
    return 1
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "[neon-codemode] ERROR: bun not found and curl is unavailable." >&2
    return 1
  fi
  select_artifact

  INSTALL_ROOT="${BUN_INSTALL:-$HOME/.bun}"
  BIN_DIR="$INSTALL_ROOT/bin"
  LOCK_DIR="$INSTALL_ROOT/.neon-codemode-install.lock"
  umask 077
  mkdir -p "$BIN_DIR"

  if mkdir "$LOCK_DIR" 2>/dev/null; then
    STAGE_DIR=""
    cleanup() {
      [ -n "$STAGE_DIR" ] && rm -rf "$STAGE_DIR" 2>/dev/null || true
      rmdir "$LOCK_DIR" 2>/dev/null || true
    }
    trap cleanup EXIT INT TERM

    STAGE_DIR="$(mktemp -d "$INSTALL_ROOT/.stage.XXXXXX")"
    ZIP_PATH="$STAGE_DIR/$ARTIFACT"
    URL="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${ARTIFACT}"

    echo "[neon-codemode] bun not found; downloading pinned bun v${BUN_VERSION} (${ARTIFACT})..." >&2
    curl -fsSL --proto '=https' --tlsv1.2 --retry 2 -o "$ZIP_PATH" "$URL" >&2

    ACTUAL_SHA="$(sha256_file "$ZIP_PATH")"
    if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
      echo "[neon-codemode] ERROR: SHA-256 mismatch for ${ARTIFACT}!" >&2
      echo "[neon-codemode]   expected: $EXPECTED_SHA" >&2
      echo "[neon-codemode]   actual:   $ACTUAL_SHA" >&2
      return 1
    fi

    if command -v unzip >/dev/null 2>&1; then
      unzip -q -j "$ZIP_PATH" "*/bun" -d "$STAGE_DIR" >&2
    elif command -v python3 >/dev/null 2>&1; then
      python3 -c '
import sys, zipfile, shutil
with zipfile.ZipFile(sys.argv[1]) as z:
    member = next(m for m in z.namelist() if m.endswith("/bun"))
    with z.open(member) as src, open(sys.argv[2], "wb") as dst:
        shutil.copyfileobj(src, dst)
' "$ZIP_PATH" "$STAGE_DIR/bun" >&2
    else
      echo "[neon-codemode] ERROR: neither unzip nor python3 found to extract verified bun archive." >&2
      return 1
    fi

    chmod 755 "$STAGE_DIR/bun"
    mv -f "$STAGE_DIR/bun" "$BIN_DIR/bun"
    cleanup
    trap - EXIT INT TERM
  else
    i=0
    while [ -d "$LOCK_DIR" ] && [ "$i" -lt 60 ]; do
      sleep 1
      i=$((i + 1))
    done
  fi
}

BUN_BIN="$(find_bun || true)"
if [ -z "$BUN_BIN" ]; then
  install_pinned_bun
  BUN_BIN="$(find_bun || true)"
fi

if [ -z "$BUN_BIN" ]; then
  echo "[neon-codemode] ERROR: bun is unavailable." >&2
  exit 1
fi

exec "$BUN_BIN" "$@"
