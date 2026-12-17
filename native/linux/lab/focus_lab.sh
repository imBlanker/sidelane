#!/usr/bin/env bash
# Sidelane focus-safety lab (Linux / KDE Wayland): which AT-SPI actions drive a window WITHOUT
# activating it? Runs every probe in the isolated lab (see lab_env.sh). Prints JSON lines.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC2016  # $1 is expanded by the inner bash on purpose
exec "$here/lab_env.sh" bash -c 'python3 -u "$1/focus_lab.py" && python3 -u "$1/focus_lab_toolkits.py" && python3 -u "$1/hidden_lab.py"' _ "$here"
