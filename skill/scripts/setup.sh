#!/usr/bin/env bash
# zcode-mcp one-shot setup: build the bridge, ensure a Node >= 24 runtime for the
# zcode app-server child, and register it into MCP clients. Idempotent.
#
# Usage: bash setup.sh [repo_dir] [--register codex|claude|all] [--no-register]
#   repo_dir defaults to ~/zcode_mcp (cloned from GitHub if missing).

set -euo pipefail

REPO_URL="https://github.com/TechYan/zcode_mcp.git"
NODE_VERSION="24.21.0"
RUNTIME_ROOT="$HOME/.zcode-mcp/runtime"

REPO_DIR="$HOME/zcode_mcp"
REGISTER="all"
while [ $# -gt 0 ]; do
  case "$1" in
    --register) REGISTER="${2:-all}"; shift ;;
    --register=*) REGISTER="${1#--register=}" ;;
    --no-register) REGISTER="none" ;;
    -*) printf 'unknown option: %s\n' "$1" >&2; exit 2 ;;
    *) REPO_DIR="$1" ;;
  esac
  shift
done

log() { printf '\033[1;32m[zcode-mcp]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[zcode-mcp] %s\033[0m\n' "$*" >&2; exit 1; }

# --- 1. repo + build ---------------------------------------------------------
if [ ! -f "$REPO_DIR/package.json" ]; then
  log "cloning $REPO_URL -> $REPO_DIR"
  git clone "$REPO_URL" "$REPO_DIR"
fi
cd "$REPO_DIR"
log "building in $REPO_DIR"
if [ -f package-lock.json ]; then npm ci --silent; else npm install --silent; fi
npm run build
[ -f dist/index.js ] || die "build failed: dist/index.js missing"

# --- 2. Node >= 24 runtime for the zcode child -------------------------------
need_runtime=1
if ls "$RUNTIME_ROOT"/node-v2[4-9].*/bin/node >/dev/null 2>&1; then
  need_runtime=0
elif command -v node >/dev/null 2>&1; then
  sys_major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$sys_major" -ge 24 ] && need_runtime=0
fi
if [ "$need_runtime" -eq 1 ]; then
  case "$(uname -m)" in
    arm64) NODE_ARCH="darwin-arm64" ;;
    x86_64) NODE_ARCH="darwin-x64" ;;
    *) die "unsupported arch $(uname -m); install Node >= 24 manually and set ZCODE_NODE_BIN" ;;
  esac
  TARBALL="node-v${NODE_VERSION}-${NODE_ARCH}.tar.gz"
  DIST_URL="https://nodejs.org/dist/v${NODE_VERSION}"
  log "downloading portable Node $NODE_VERSION ($NODE_ARCH)"
  mkdir -p "$RUNTIME_ROOT"
  # Private scratch dir (not a guessable /tmp path) and a checksum check before anything is unpacked.
  DL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/zcode-mcp-node.XXXXXX")"
  trap 'rm -rf "$DL_DIR"' EXIT
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$DL_DIR/$TARBALL" "$DIST_URL/$TARBALL"
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$DL_DIR/SHASUMS256.txt" "$DIST_URL/SHASUMS256.txt"
  EXPECTED="$(awk -v f="$TARBALL" '$2 == f { print $1 }' "$DL_DIR/SHASUMS256.txt")"
  [ -n "$EXPECTED" ] || die "no checksum for $TARBALL in SHASUMS256.txt"
  ACTUAL="$(shasum -a 256 "$DL_DIR/$TARBALL" | awk '{ print $1 }')"
  [ "$EXPECTED" = "$ACTUAL" ] || die "checksum mismatch for $TARBALL (expected $EXPECTED, got $ACTUAL)"
  log "checksum OK ($ACTUAL)"
  tar -xzf "$DL_DIR/$TARBALL" -C "$RUNTIME_ROOT"
  "$RUNTIME_ROOT/node-v${NODE_VERSION}-${NODE_ARCH}/bin/node" --version || die "portable node broken"
fi
log "Node runtime OK ($RUNTIME_ROOT or system >= 24)"

# --- 3. register clients ------------------------------------------------------
SERVER_JS="$(cd "$REPO_DIR" && pwd)/dist/index.js"
case "$SERVER_JS" in
  *'"'*|*\\*) die "repo path must not contain quotes or backslashes (it is written into TOML): $SERVER_JS" ;;
esac
register_codex() {
  CODEX_CONFIG="$HOME/.codex/config.toml"
  [ -f "$CODEX_CONFIG" ] || touch "$CODEX_CONFIG"
  if grep -q '\[mcp_servers\.zcode\]' "$CODEX_CONFIG"; then
    log "codex: already registered"
  else
    printf '\n[mcp_servers.zcode]\ncommand = "node"\nargs = ["%s"]\n' "$SERVER_JS" >> "$CODEX_CONFIG"
    log "codex: registered ($CODEX_CONFIG)"
  fi
}
register_claude() {
  if command -v claude >/dev/null 2>&1; then
    claude mcp add zcode -- node "$SERVER_JS" && log "claude: registered" || log "claude: registration skipped"
  else
    log "claude: CLI not found, skipped (add manually: claude mcp add zcode -- node $SERVER_JS)"
  fi
}

case "$REGISTER" in
  codex) register_codex ;;
  claude) register_claude ;;
  all) register_codex; register_claude ;;
  none) log "registration skipped (--no-register)" ;;
  *) die "unknown --register target: $REGISTER" ;;
esac

log "done. Verify inside your MCP client: call zcode_check (expect status: ok, models non-empty)."
