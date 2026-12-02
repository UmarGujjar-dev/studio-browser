#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"

echo "Installing Studio Browser server..."
(cd "$ROOT/server" && npm install --no-audit --no-fund && npm run build)

echo "Building Studio Browser UI bundle..."
(cd "$ROOT/ui" && npm install --no-audit --no-fund && npm run build)

PLUGIN_DIR="$HOME/.gemini/config/plugins/studio-browser"
mkdir -p "$(dirname "$PLUGIN_DIR")"
rm -rf "$PLUGIN_DIR"
ln -s "$ROOT" "$PLUGIN_DIR"

echo "Studio Browser installed to $PLUGIN_DIR!"
echo "Open it from Antigravity Studio's '+' side pane menu or left sidebar."
