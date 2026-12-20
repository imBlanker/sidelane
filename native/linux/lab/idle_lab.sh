#!/usr/bin/env bash
# Run after npm run build. Private home, virtual KWin, session bus, AT-SPI, Chromium and Konsole.
set -euo pipefail
if [[ ${0##*/} != idle-lab-session ]]; then
  root=$(cd "$(dirname "$0")/../../.." && pwd)
  work=$(mktemp -d /tmp/sidelane-idle.XXXXXXXX)
  trap 'rm -rf "$work"' EXIT
  mkdir -m 700 "$work/run"
  install -m 700 "$0" "$work/idle-lab-session"
  status=0
  timeout 65 env -i PATH="$PATH" LANG=C.UTF-8 HOME="$work" XDG_RUNTIME_DIR="$work/run" ROOT="$root" \
    dbus-run-session -- kwin_wayland --virtual --xwayland --socket sl-idle --no-global-shortcuts \
    --exit-with-session "$work/idle-lab-session" >"$work/log" 2>&1 || status=$?
  if [[ -f $work/result ]]; then head -n 60 "$work/result"; fi
  if [[ $status != 0 || ! -f $work/passed ]]; then tail -n 15 "$work/log" >&2; exit 1; fi
  exit 0
fi
[[ $0 == "$HOME/idle-lab-session" && $HOME == /tmp/sidelane-idle.* && $XDG_RUNTIME_DIR == "$HOME/run" ]]
[[ $WAYLAND_DISPLAY == sl-idle && -S $XDG_RUNTIME_DIR/sl-idle && -n $DISPLAY ]]
cd "$HOME"
exec >result 2>&1
busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b true
# The isolated compositor has no Plasma screen locker. Only stand in for its GetActive method.
python3 - <<'PY' &
import dbus, dbus.service, dbus.mainloop.glib
from gi.repository import GLib
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
class Screen(dbus.service.Object):
    @dbus.service.method('org.freedesktop.ScreenSaver', out_signature='b')
    def GetActive(self): return False
screen=Screen(dbus.service.BusName('org.freedesktop.ScreenSaver', bus=dbus.SessionBus()), '/org/freedesktop/ScreenSaver')
GLib.MainLoop().run()
PY
locker=$!
QT_QPA_PLATFORM=wayland QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1 konsole --separate --nofork -e /usr/bin/sleep 60 >terminal.log 2>&1 &
terminal=$!
trap 'kill "$locker" "$terminal" 2>/dev/null || true' EXIT
sleep 2
printf '%s' '<title>SL-INPUT</title><div contenteditable="true" autofocus role="textbox" aria-label="lab"></div>' >input.html
python3 -B "$ROOT/native/linux/sidelane_xwayland.py" /usr/lib/chromium/chromium --ozone-platform=x11 \
  --no-first-run --no-default-browser-check --disable-gpu --force-renderer-accessibility --password-store=basic \
  --user-data-dir="$HOME/profile" --app="file://$HOME/input.html" >browser.log 2>&1 &
sleep 4
cd "$ROOT"
node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { LinuxHost } from './dist/native/linux.js';
import { DesktopSession } from './dist/native/desktop.js';
import { prepareIdleDesktop } from './dist/native/idle-switch.js';
import { mergePolicy } from './dist/policy/policy.js';
const host = await LinuxHost.start();
const session = new DesktopSession(async () => host, mergePolicy({}), {
  remotePrompt: async () => 'allow-once', idleSwitch: {apps: ['/usr/lib/chromium/chromium'], prepare: prepareIdleDesktop},
});
try {
  const wins = await host.windows();
  const app = wins.find(w => w.title.includes('SL-INPUT'));
  const term = wins.find(w => w.exePath === '/usr/bin/konsole');
  assert(app && term, JSON.stringify(wins));
  assert.equal((await host.focusState()).activeWindowId, app.id);
  const result = await session.bind(app.title, app.app, {id:app.id, prepareBackground:true});
  assert.match(result, /Switched the idle remote desktop/);
  assert.equal((await host.focusState()).activeWindowId, term.id);
  const snap = await session.snapshot();
  const match = snap.match(/textbox "lab" \[internally focused\] \[ref=(w\d+)\]/);
  assert(match, snap);
  const typed = await session.type(match[1], '后台测试');
  assert.match(typed, /Typed via Xwayland.*Focus untouched/);
  assert.match(await session.snapshot(), /value="后台测试"/);
  assert.equal((await host.focusState()).activeWindowId, term.id);
  console.log('PASS: idle handoff, focused editor, exact Chinese readback, Konsole stayed in front');
} finally { await session.close(); host.close(); }
JS
touch "$HOME/passed"
