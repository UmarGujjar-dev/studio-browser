#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"

echo "Installing Studio Browser server..."
(cd "$ROOT/server" && npm install --no-audit --no-fund && npm run build)

echo "Building Studio Browser UI bundle..."
(cd "$ROOT/ui" && npm install --no-audit --no-fund && npm run build)

PLUGIN_DIR="$HOME/.gemini/config/plugins/studio-browser"
rm -rf "$PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR/server" "$PLUGIN_DIR/ui"
cp "$ROOT/plugin.json" "$ROOT/mcp_config.json" "$PLUGIN_DIR/"
cp -r "$ROOT/skills" "$ROOT/rules" "$PLUGIN_DIR/"
cp "$ROOT/server/package.json" "$PLUGIN_DIR/server/"
cp -r "$ROOT/server/dist" "$ROOT/server/node_modules" "$PLUGIN_DIR/server/"
cp -r "$ROOT/ui/dist" "$PLUGIN_DIR/ui/"

echo "Studio Browser installed to $PLUGIN_DIR!"
echo "Open it from Antigravity Studio's '+' side pane menu or left sidebar."
