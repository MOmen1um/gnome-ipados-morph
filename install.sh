#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

UUID="ipados-morph@custom"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

rm -rf "$DEST"
mkdir -p "$DEST/schemas"
cp -f ./*.js metadata.json "$DEST/"
cp -f schemas/*.xml "$DEST/schemas/"
glib-compile-schemas "$DEST/schemas/"

echo "Установлено в $DEST"
echo "Включи расширение: gnome-extensions enable $UUID"
