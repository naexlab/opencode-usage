#!/usr/bin/env bash
# OpenCode usage plugin installer.
# Usage:
#   install.sh [--key oc_sk_...] [--range 7d|30d|90d] [--force] [--uninstall]
# Installs the plugin into OpenCode's global plugin discovery directory and
# stores the Console API key in <config>/opencode/go-usage.json (chmod 600).
set -euo pipefail

REPO_GITHUB="https://github.com/naexlab/opencode-usage.git"
REPO_GITCODE="https://gitcode.com/naexlab/opencode-usage.git"
PKG_DIR_NAME="opencode-usage"

CFG_ROOT="${XDG_CONFIG_HOME:-$HOME/.config}"
OPENCODE_DIR="$CFG_ROOT/opencode"
PLUGINS_DIR="$OPENCODE_DIR/plugins"
DEST="$PLUGINS_DIR/$PKG_DIR_NAME"
KEY_FILE="$OPENCODE_DIR/go-usage.json"

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --key <oc_sk_...>    OpenCode Console API key (Usage: Read). Asked interactively if omitted.
  --range <7d|30d|90d> Console usage window shown for Go tokens (default: 30d)
  --force              Install even if the plugin is already referenced in cli.json / opencode.json
  --uninstall          Remove the installed plugin and the stored key file
  -h, --help           Show this help
EOF
}

KEY=""
RANGE="30d"
UNINSTALL=0
FORCE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --key) KEY="${2:-}"; shift 2 ;;
    --range) RANGE="${2:-}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ $UNINSTALL -eq 1 ]]; then
  rm -rf "$DEST"
  rm -f "$KEY_FILE"
  rmdir "$PLUGINS_DIR" 2>/dev/null || true
  echo "Removed $DEST"
  echo "Removed $KEY_FILE"
  exit 0
fi

[[ "$RANGE" =~ ^(7d|30d|90d)$ ]] || RANGE="30d"

# Guard against double-loading: if another config entry already references this
# plugin, installing the discovery copy would load it twice.
for f in "$OPENCODE_DIR/cli.json" "$OPENCODE_DIR/opencode.json"; do
  if [[ -f "$f" ]] && grep -q "opencode-usage" "$f" && [[ $FORCE -ne 1 ]]; then
    echo "ERROR: '$f' already references opencode-usage." >&2
    echo "Installing a second copy would load the plugin twice." >&2
    echo "Remove that entry first, or re-run with --force." >&2
    exit 1
  fi
done

command -v git >/dev/null 2>&1 || { echo "ERROR: git is required" >&2; exit 1; }
mkdir -p "$PLUGINS_DIR"

if [[ -d "$DEST/.git" ]]; then
  echo "Updating existing install at $DEST"
  git -C "$DEST" pull --ff-only >/dev/null 2>&1 || true
else
  echo "Cloning plugin into $DEST"
  rm -rf "$DEST"
  git clone --depth 1 --quiet "$REPO_GITHUB" "$DEST" 2>/dev/null \
    || git clone --depth 1 --quiet "$REPO_GITCODE" "$DEST" \
    || { echo "ERROR: clone failed (checked GitHub and GitCode)" >&2; exit 1; }
fi
[[ -f "$DEST/src/tui.tsx" ]] || { echo "ERROR: install looks incomplete (src/tui.tsx missing)" >&2; exit 1; }

# Key: --key wins, then an existing key file, otherwise ask on the terminal.
if [[ -z "$KEY" && -f "$KEY_FILE" ]]; then
  echo "Existing key file found: $KEY_FILE (kept as-is)"
elif [[ -z "$KEY" ]]; then
  if [[ -r /dev/tty ]]; then
    printf "OpenCode Console API key (oc_sk_..., needs Usage: Read): "
    IFS= read -r KEY < /dev/tty || KEY=""
  fi
fi

if [[ -n "$KEY" ]]; then
  code="$(curl -sS -o /dev/null -w '%{http_code}' \
    "https://opencode.ai/console/api/v2/usage/export?range=7d" \
    -H "Authorization: Bearer $KEY" || echo 000)"
  case "$code" in
    200) echo "API key OK (usage export returned 200)" ;;
    401) echo "WARNING: API key check returned 401 (invalid or expired)" ;;
    403) echo "WARNING: API key check returned 403 (needs Usage: Read; member keys cannot read workspace usage)" ;;
    *) echo "WARNING: API key check returned $code (network issue?)" ;;
  esac
  printf '{\n  "consoleApiKey": "%s",\n  "consoleRange": "%s"\n}\n' "$KEY" "$RANGE" > "$KEY_FILE"
  chmod 600 "$KEY_FILE"
  echo "Key saved to $KEY_FILE (chmod 600)"
else
  echo "No key provided. Go token stats will stay local until a key is added:"
  echo "  re-run with --key, or write {\"consoleApiKey\": \"oc_sk_...\"} to $KEY_FILE"
fi

echo
echo "Installed. OpenCode reloads plugins automatically:"
echo "  - sidebar shows Go allowance + Go tokens + Top 5 Go models"
echo "  - /usage opens the detailed dialog"
