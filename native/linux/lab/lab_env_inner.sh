#!/usr/bin/env bash
# Runs inside the private D-Bus session created by lab_env.sh.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
browser=${SIDELANE_LAB_BROWSER:-chromium}
work=$(mktemp -d /tmp/sidelane-lab.XXXXXX)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; sleep 0.5; rm -rf "$work"; }
trap cleanup EXIT

# Accessibility on - only in this private session.
busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b true

# A stand-in notification service that answers Sidelane's permission prompts like a user would.
SIDELANE_LAB_WORK="$work" python3 "$here/fake_notifyd.py" >"$work/notifyd.log" 2>&1 &
pids+=($!)

sock=sidelane-lab-$$
kwin_wayland --virtual --socket "$sock" --width 1400 --height 900 >"$work/kwin.log" 2>&1 &
pids+=($!)
for _ in $(seq 50); do [ -S "${XDG_RUNTIME_DIR}/$sock" ] && break; sleep 0.1; done
[ -S "${XDG_RUNTIME_DIR}/$sock" ] || { echo "lab: nested kwin did not start" >&2; cat "$work/kwin.log" >&2; exit 1; }

export WAYLAND_DISPLAY=$sock QT_QPA_PLATFORM=wayland GDK_BACKEND=wayland QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1
unset DISPLAY
common=(--ozone-platform=wayland --no-first-run --no-default-browser-check --disable-gpu --force-renderer-accessibility
        --disable-features=Translate --password-store=basic)

# Targets first ...
"$browser" "${common[@]}" --user-data-dir="$work/target" --app="file://$here/target.html" >"$work/target.log" 2>&1 &
pids+=($!)
python3 "$here/gtk_target.py" >"$work/gtk.log" 2>&1 &
pids+=($!)
kdialog --title QTLAB --inputbox "Qt lab" "" >"$work/qt.log" 2>&1 &
pids+=($!)
sleep 5
# ... then "the user's window", which therefore holds focus (separate process and profile).
"$browser" "${common[@]}" --user-data-dir="$work/user" --app="data:text/html,<title>LAB-USER</title><h1>user is typing here</h1>" >"$work/user.log" 2>&1 &
pids+=($!)
sleep 4

export SIDELANE_LAB=1 SIDELANE_LAB_WORK="$work"
"$@"
