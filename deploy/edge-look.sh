#!/usr/bin/env bash
# Opens the package that deploy/edge-linux.sh left in .build/edge/find3r-edge on a screen that nobody sees, takes its
# picture into .eval/linux/, closes it and looks whether anything is left. Then it installs and removes the package.
set -euo pipefail
cd "$(dirname "$0")/.."
folder=$PWD/.build/edge/find3r-edge
[[ -x $folder/find3r-edge ]] || { echo "Run deploy/edge-linux.sh first." >&2; exit 1; }
out=$PWD/.eval/linux
work=$(mktemp -d)
mkdir -p "$out" "$work/run"
chmod 700 "$work/run"
export XDG_RUNTIME_DIR=$work/run
unset WAYLAND_DISPLAY FIND3R_SERVICE
mkfifo "$work/display"
Xvfb -displayfd 3 -screen 0 1400x900x24 3>"$work/display" >"$out/screen.log" 2>&1 &
screen=$!
trap 'kill "$screen" 2>/dev/null || true; rm -rf "$work"' EXIT
# Xvfb sends the display number once it accepts connections. GPUI connects on startup.
if ! read -r -t 15 display <"$work/display" || [[ ! $display =~ ^[0-9]+$ ]]; then
  echo "Xvfb did not start." >&2
  cat "$out/screen.log" >&2
  exit 1
fi
export DISPLAY=:$display
# It may be the package of a release.
export FIND3R_REPORT=false
fail() { echo "$1" >&2; cat "$out/window.log" >&2; exit 1; }

# With a space in the path, as people have it.
cp -R "$folder" "$work/a folder"
options=()
if [[ ${FIND3R_TEST_RESTART:-} == true ]]; then options+=(--updated); fi
FIND3R_DATA_DIR=$work/data "$work/a folder/find3r-edge" "${options[@]}" >"$out/window.log" 2>&1 &
window=$!
id=
for _ in {1..60}; do
  sleep 0.5
  id=$(xwininfo -root -tree 2>/dev/null | awk '/"Find3r"/ { print $1; exit }') && [[ -n $id ]] && break
  kill -0 $window 2>/dev/null || fail "The window ended by itself."
done
[[ -n $id ]] || fail "There was no window."
color=0
for _ in {1..20}; do
  sleep 0.5
  import -window "$id" "$out/window.png"
  color=$(identify -format %k "$out/window.png")
  ((color > 24)) && break
done
((color > 24)) || fail "The window is blank: $color colours."
kill -0 $window 2>/dev/null || fail "The window ended by itself."
[[ -e $work/data/find3r.lock ]] || fail "The service never opened its data folder."
pgrep -f "$work/a folder/find3r-service" >/dev/null || fail "The service does not run."
if [[ ${FIND3R_TEST_RESTART:-} == true ]]; then
  for _ in {1..30}; do grep -qx ready "$out/window.log" && break; sleep 0.5; done
  grep -qx ready "$out/window.log" || fail "The new window did not confirm a healthy helper."
fi

# The window may be gone before xdotool lets go of the keys, which it calls an error. What counts is looked at below.
xdotool windowfocus "$id"
xdotool key --window "$id" ctrl+q || true
for _ in {1..20}; do kill -0 $window 2>/dev/null || break; sleep 0.5; done
kill -0 $window 2>/dev/null && fail "Ctrl+Q did not end the app."
wait $window || fail "The app ended with $?."
sleep 1
! pgrep -f "$work/a folder/find3r-service" >/dev/null || fail "The service kept running without its window."

export XDG_DATA_HOME=$work/share
"$work/a folder/install.sh"
entry=$XDG_DATA_HOME/applications/find3r-edge.desktop
grep -qx "Exec=\"$XDG_DATA_HOME/find3r-edge/find3r-edge\"" "$entry"
if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$entry"; fi
cmp "$folder/find3r-service" "$XDG_DATA_HOME/find3r-edge/find3r-service"
"$XDG_DATA_HOME/find3r-edge/install.sh"
workspace="$XDG_DATA_HOME/.find3r-edge.update"
[[ -d $workspace ]] || fail "The installer skipped the shared lock."
(
  flock -n 9
  if "$XDG_DATA_HOME/find3r-edge/install.sh" remove; then
    fail "The manual installer removed an app in the middle of a restart."
  fi
) 9>>"$workspace/lock"
[[ -x $XDG_DATA_HOME/find3r-edge/find3r-edge ]] || fail "A blocked removal changed the installed app."
touch "$workspace/pending"
if "$work/a folder/install.sh"; then fail "The manual installer ignored the recovery journal."; fi
rm "$workspace/pending"
"$XDG_DATA_HOME/find3r-edge/install.sh" remove
[[ ! -e $XDG_DATA_HOME/find3r-edge && ! -e $entry ]] || { echo "install.sh remove left something." >&2; exit 1; }
echo "$out/window.png has $color colours. The app opened, closed, and was installed and removed."
