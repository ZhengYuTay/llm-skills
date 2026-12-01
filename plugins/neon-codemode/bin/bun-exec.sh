#!/bin/sh
set -eu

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

BUN_BIN="$(find_bun || true)"

if [ -z "$BUN_BIN" ]; then
  LOCK_DIR="${TMPDIR:-/tmp}/neon-codemode-bun-install.lock"
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT INT TERM
    echo "[neon-codemode] bun not found; installing bun..." >&2
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL https://bun.sh/install | bash >&2
    else
      echo "[neon-codemode] ERROR: neither bun nor curl found on PATH." >&2
      exit 1
    fi
    rmdir "$LOCK_DIR" 2>/dev/null || true
    trap - EXIT INT TERM
  else
    # Another concurrent hook/MCP process is installing bun; wait briefly
    i=0
    while [ -d "$LOCK_DIR" ] && [ "$i" -lt 60 ]; do
      sleep 1
      i=$((i + 1))
    done
  fi
  BUN_BIN="$(find_bun || true)"
fi

if [ -z "$BUN_BIN" ]; then
  echo "[neon-codemode] ERROR: bun is unavailable after install attempt." >&2
  exit 1
fi

exec "$BUN_BIN" "$@"
