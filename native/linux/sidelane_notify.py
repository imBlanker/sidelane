# pyright: reportMissingImports=false
"""Keep one D-Bus sender alive for one consent prompt, without blocking the AT-SPI helper.

Plasma removes action buttons as soon as the client that called Notify disconnects.
A separate monitor also cannot receive replies sent only to that client's unique name.
"""
import json
import sys
import time
from contextlib import suppress

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib  # noqa: E402

IFACE = 'org.freedesktop.Notifications'
PATH = '/org/freedesktop/Notifications'


def ask(req):
    proxy = Gio.DBusProxy.new_for_bus_sync(Gio.BusType.SESSION, Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES,
                                           None, IFACE, PATH, IFACE, None)

    def call(method, params=None):
        return proxy.call_sync(method, params, Gio.DBusCallFlags.NONE, 3000, None).unpack()

    caps, = call('GetCapabilities')
    owner = proxy.get_name_owner()
    if not owner or 'actions' not in caps:
        raise RuntimeError('desktop notification service does not support action buttons')

    loop = GLib.MainLoop()
    decision = 'timeout'
    closed = False
    nid = None
    timeout = int(req['timeoutMs'])
    deadline = time.monotonic() + timeout / 1000

    def signal(_proxy, sender, name, parameters):
        nonlocal decision, closed
        if sender != owner or not nid or time.monotonic() >= deadline:
            return
        if (name, parameters.get_type_string()) not in (('ActionInvoked', '(us)'), ('NotificationClosed', '(uu)')):
            return
        notification, value = parameters.unpack()
        if notification != nid:
            return
        if name == 'NotificationClosed':
            closed = True
            decision = 'timeout' if value == 1 else 'deny-once'
        elif value in ('allow-once', 'allow-always', 'deny-once'):
            decision = value
        else:
            return
        loop.quit()

    # Subscribe before Notify; the GLib loop dispatches queued signals once we have the ID.
    proxy.connect('g-signal', signal)
    proxy.connect('notify::g-name-owner', lambda *_: loop.quit())
    hints = {'urgency': GLib.Variant('y', 2), 'resident': GLib.Variant('b', True)}
    nid, = call('Notify', GLib.Variant('(susssasa{sv}i)', (
        'Sidelane', 0, 'dialog-question', req['summary'], req['body'], req['actions'], hints, timeout)))
    if not nid:
        raise RuntimeError('notification service returned no ID')
    try:
        remaining = int((deadline - time.monotonic()) * 1000)
        if remaining > 0 and proxy.get_name_owner() == owner:
            GLib.timeout_add(remaining, loop.quit)
            loop.run()
        return decision
    finally:
        if not closed and proxy.get_name_owner() == owner:
            # Some servers close the notification themselves on action.
            with suppress(GLib.Error):
                call('CloseNotification', GLib.Variant('(u)', (nid,)))


if __name__ == '__main__':
    try:
        print(ask(json.load(sys.stdin)))
    except Exception as exc:
        sys.exit(f'cannot ask for desktop permission: {exc}')
