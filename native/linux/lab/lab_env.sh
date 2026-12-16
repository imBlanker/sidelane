#!/usr/bin/env bash
# Run a command inside the Sidelane Linux lab: a private D-Bus session (own AT-SPI bus) with a nested
# kwin_wayland on a virtual output, plus lab windows:
#   "LAB d=..."   Chromium page (native/linux/lab/target.html)    - a Chromium/Electron-style target
#   "GTKLAB ..."  GTK 3 app (gtk_target.py)                         - a GTK target
#   "QTLAB"       Qt dialog (kdialog --inputbox)                    - a Qt target
#   "LAB-USER"    a separate Chromium window that holds focus       - "the user's window"
# Nothing can touch the user's real desktop session.
#
# Usage: native/linux/lab/lab_env.sh <command...>     (env SIDELANE_LAB_BROWSER, default chromium)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
exec dbus-run-session -- bash "$here/lab_env_inner.sh" "$@"
