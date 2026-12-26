#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_SRC="$DIR/canon-g3000@local"
EXT_DEST="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/canon-g3000@local"

echo "Compiling GSettings schema..."
glib-compile-schemas "$EXT_SRC/schemas/"

mkdir -p "$(dirname "$EXT_DEST")"
ln -sfn "$EXT_SRC" "$EXT_DEST"

echo "Installed symlink: $EXT_DEST -> $EXT_SRC"
echo "Log out and back in on Wayland (or restart GNOME Shell) to load the extension."
