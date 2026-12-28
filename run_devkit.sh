#!/usr/bin/env bash
set -e

cd "$(dirname "$0")"

UUID="ipados-morph@custom"
DOCK_UUID="dash2dock-lite@https://github.com"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

rm -rf "$DEST"
mkdir -p "$DEST/schemas"
cp -f ./*.js metadata.json "$DEST/"
cp -f schemas/*.xml "$DEST/schemas/"
glib-compile-schemas "$DEST/schemas/"

ls -la "$DEST"

export MUTTER_DEBUG_DUMMY_MODE_SPECS=1280x800
exec dbus-run-session -- bash -c "gsettings set org.gnome.shell disable-user-extensions false && gsettings set org.gnome.shell enabled-extensions \"['$DOCK_UUID', '$UUID']\" && gnome-shell --devkit"
