#!/bin/sh
# Puts Find3r Edge into the menu of your desktop, for you alone and without root. It copies this folder to
# ~/.local/share/find3r-edge. `./install.sh remove` takes all of that away again and leaves your remotes alone, which are
# in ~/.config/find3r-edge.
set -eu
data="${XDG_DATA_HOME:-$HOME/.local/share}"
home="$data/find3r-edge"
entry="$data/applications/find3r-edge.desktop"
own="$(cd "$(dirname "$0")" && pwd)"

if [ "${1:-}" = remove ]; then
  rm -rf "$home" "$entry"
  echo "Removed Find3r Edge. Your remotes are still in ~/.config/find3r-edge."
  exit 0
fi
if [ "$own" != "$home" ]; then
  mkdir -p "$data/applications"
  # A new copy takes the old one's place whole, so a running window keeps its files.
  rm -rf "$home.new"
  cp -R "$own" "$home.new"
  rm -rf "$home"
  mv "$home.new" "$home"
fi
cat >"$entry" <<ENTRY
[Desktop Entry]
Type=Application
Name=Find3r Edge
Comment=Browse S3 storage like files
Exec="$home/find3r-edge"
Icon=$home/find3r-edge.png
Terminal=false
Categories=Utility;FileTools;FileManager;
StartupWMClass=find3r-edge
ENTRY
echo "Find3r Edge is in the menu. It lies in $home."
