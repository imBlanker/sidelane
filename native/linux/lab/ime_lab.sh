#!/usr/bin/env bash
# A second focus lab: preserving the foreground window is NOT enough to preserve an IME composition.
# Usage: bash native/linux/lab/ime_lab.sh [baseline|shared|isolated|backend|takeover]
set -euo pipefail

if [[ ${0##*/} != ime-lab-session ]]; then
  mode=${1:-isolated}
  case "$mode" in baseline|shared|isolated|backend|takeover) ;; *) echo 'expected baseline, shared, isolated, backend or takeover' >&2; exit 2;; esac
  here=$(cd "$(dirname "$0")" && pwd)
  work=$(mktemp -d /tmp/sidelane-ime.XXXXXXXX)
  trap 'rm -rf "$work"' EXIT
  mkdir -m 700 "$work/run"
  install -m 700 "$0" "$work/ime-lab-session"
  # Do not inherit a display, session bus, input-method address, real home or browser profile.
  status=0
  timeout 60 env -i PATH="$PATH" LANG=C.UTF-8 HOME="$work" XDG_RUNTIME_DIR="$work/run" \
    LAB_DIR="$here" IME_CASE="$mode" dbus-run-session -- kwin_wayland --virtual --xwayland \
    --socket sidelane-ime --no-global-shortcuts --exit-with-session "$work/ime-lab-session" \
    >"$work/kwin.log" 2>&1 || status=$?
  if [[ -f "$work/result" ]]; then head -n 80 "$work/result"; fi
  if [[ $status != 0 || ! -f "$work/passed" ]]; then
    if [[ ! -s "$work/result" ]]; then tail -n 20 "$work/kwin.log" >&2; fi
    exit 1
  fi
  exit 0
fi

# KWin runs this copy after its own Xwayland and Wayland sockets are ready.
[[ $0 == "$HOME/ime-lab-session" && $HOME == /tmp/sidelane-ime.* && $XDG_RUNTIME_DIR == "$HOME/run" ]]
[[ $WAYLAND_DISPLAY == sidelane-ime && -S $XDG_RUNTIME_DIR/sidelane-ime && -n $DISPLAY ]]
cd "$HOME"
exec >result 2>&1
if [[ $IME_CASE == backend || $IME_CASE == takeover ]]; then
  busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b true
fi
mkdir -p .config/fcitx5
printf '%s\n' '[Groups/0]' 'Name=Lab' 'Default Layout=us' 'DefaultIM=rime' \
  '[Groups/0/Items/0]' 'Name=keyboard-us' '[Groups/0/Items/1]' 'Name=rime' '[GroupOrder]' '0=Lab' >.config/fcitx5/profile
export GTK_IM_MODULE=fcitx QT_IM_MODULE=fcitx XMODIFIERS=@im=fcitx
fcitx5 -D --disable=notificationitem,notifications,clipboard,waylandim,wayland >fcitx.log 2>&1 &
ime=$!
# Rime writes its profile on exit; wait for it before deleting the disposable home.
trap 'kill "$ime" 2>/dev/null || true; wait "$ime" 2>/dev/null || true' EXIT
# Check ownership before fcitx5-remote is allowed to select Rime. Never switch the user's IME.
for _ in {1..50}; do
  owner=$(busctl --user call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus \
    GetConnectionUnixProcessID s org.fcitx.Fcitx5 2>/dev/null || true)
  [[ $owner == "u $ime" ]] && break
  sleep .1
done
[[ $owner == "u $ime" ]] || { tail -n 10 fcitx.log; exit 1; }
python3 -B -u "$LAB_DIR/ime_lab.py"
touch passed
