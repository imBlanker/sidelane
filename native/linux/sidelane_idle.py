"""One SSH bind-time handoff to an existing Konsole. No keystrokes, no focus restoration.

Requires KDE 6, pywayland (ext-idle-notify-v1 v2), PyGObject and an opted-in Xwayland
app. The caller holds its Sidelane window lease and rechecks identities after the wait.
"""
import json
import os
from pathlib import Path
import select
import sys
import tempfile
import time
import uuid

import sidelane_xwayland as xw
from sidelane_xwayland import Refused, require


def verify(pid, exe, terminal):
    require(type(pid) is int and type(terminal) is int and pid > 1 and terminal > 1 and pid != terminal,
            'invalid window owners')
    require(os.readlink(f'/proc/{pid}/exe') == exe and xw.registered(pid), 'not an opted-in Xwayland process')
    require(os.readlink(f'/proc/{terminal}/exe') == '/usr/bin/konsole', 'Konsole identity changed')


def watch_idle(display):
    from pywayland.protocol.ext_idle_notify_v1 import ExtIdleNotifierV1
    from pywayland.protocol.wayland import WlSeat

    registry = display.get_registry()
    devices = {}
    state = {'idle': False, 'changed': False}

    def found(reg, name, interface, version):
        if interface in ('wl_seat', 'ext_idle_notifier_v1'):
            devices[name] = (interface, version)
            state['changed'] = True

    def removed(_reg, name):
        if name in devices:
            state['changed'] = True

    registry.dispatcher['global'] = found
    registry.dispatcher['global_remove'] = removed
    display.roundtrip()
    seats = [n for n, (kind, _) in devices.items() if kind == 'wl_seat']
    monitors = [n for n, (kind, version) in devices.items() if kind == 'ext_idle_notifier_v1' and version >= 2]
    require(len(seats) == len(monitors) == 1, 'need one Wayland seat and ext-idle-notify v2')
    state['changed'] = False
    seat = registry.bind(seats[0], WlSeat, 1)
    monitor = registry.bind(monitors[0], ExtIdleNotifierV1, 2)
    notification = monitor.get_input_idle_notification(10_000, seat)
    notification.dispatcher['idled'] = lambda _: state.update(idle=True)
    notification.dispatcher['resumed'] = lambda _: state.update(changed=True)
    display.flush()
    deadline = time.monotonic() + 11.5
    while not state['idle']:
        left = deadline - time.monotonic()
        require(left > 0 and select.select([display.get_fd()], [], [], left)[0], 'no confirmed 10-second idle interval')
        display.dispatch(block=True)

    def recheck():
        # Retain the Wayland proxies up to the final round trip, including during the SSH-side check.
        require(not any(p.destroyed for p in (registry, seat, monitor, notification)), 'idle monitor disconnected')
        display.roundtrip()
        require(not state['changed'], 'remote input resumed or seat changed')

    recheck()
    return recheck


def script(pid, terminal):
    # Only integers reach this program. Do not interpolate captions, executable names or agent input.
    return f'''const src = workspace.activeWindow;
const windows = workspace.windowList().filter(w => w.normalWindow && !w.minimized);
const targets = windows.filter(w => w.pid === {terminal} && w.resourceClass === "org.kde.konsole");
if (src && src.pid === {pid} && !src.fullScreen && !src.modal &&
    windows.filter(w => w.pid === {pid}).length === 1 && windows.includes(src) && targets.length === 1) {{
    const dst = targets[0];
    if (!dst.fullScreen && !dst.modal && dst.output === src.output &&
        (dst.onAllDesktops || dst.desktops.includes(workspace.currentDesktop)) && workspace.activeWindow === src)
        workspace.activeWindow = dst;
}}'''


def prepare(pid, exe, terminal):
    from gi.repository import Gio, GLib
    from pywayland.client import Display

    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    def call(name, path, interface, method, args=None):
        return bus.call_sync(name, path, interface, method, args, None, Gio.DBusCallFlags.NO_AUTO_START, 1500, None).unpack()

    def unlocked():
        result = call('org.freedesktop.ScreenSaver', '/org/freedesktop/ScreenSaver', 'org.freedesktop.ScreenSaver', 'GetActive')
        require(result == (False,), 'screen is locked or lock state is unknown')

    def scripting(method, signature, *args):
        return call('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting', method, GLib.Variant(signature, args))[0]

    verify(pid, exe, terminal)
    unlocked()
    with Display() as display:
        check_idle = watch_idle(display)
        print('ready', flush=True)
        require(sys.stdin.readline() == 'proceed\n', 'session ended')
        verify(pid, exe, terminal)
        with tempfile.TemporaryDirectory(prefix='sl-idle-', dir=xw.runtime_dir()) as folder:
            path = Path(folder) / 'switch.js'
            path.write_text(script(pid, terminal), encoding='utf8')
            name = 'sidelane-idle-' + uuid.uuid4().hex
            number = scripting('loadScript', '(ss)', str(path), name)
            require(type(number) is int and number >= 0, 'KWin rejected preparation')
            try:
                verify(pid, exe, terminal)
                unlocked()
                check_idle()
                require(not select.select([sys.stdin], [], [], 0)[0], 'session disconnected')
                call('org.kde.KWin', f'/Scripting/Script{number}', 'org.kde.kwin.Script', 'run')
            finally:
                scripting('unloadScript', '(s)', name)
        # KWin may silently refuse. The parent independently verifies the exact foreground window.
        print('switched', flush=True)


if __name__ == '__main__':
    try:
        prepare(**json.loads(sys.stdin.readline()))
    except Refused as error:
        print(error, flush=True)
        sys.exit(1)
    except Exception as error:  # no environment, script text or D-Bus details in MCP results
        print(f'KDE/Wayland idle check failed ({type(error).__name__})', flush=True)
        sys.exit(1)
