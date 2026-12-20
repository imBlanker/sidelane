#!/usr/bin/env python3
"""A stand-in for the desktop's notification service, for the isolated lab only (its private session
bus has no plasmashell). It plays the user: every notification with actions is answered with the action
named in $SIDELANE_LAB_ANSWER (default allow-once) shortly after it appears, or expires on "none".
Each Notify call is appended to $SIDELANE_LAB_WORK/notifications.log so tests can check what was asked."""
import os
import sys
import tempfile

import gi  # type: ignore[import-not-found]  # PyGObject: present on the Linux lab host only

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # type: ignore[import-not-found]  # noqa: E402

XML = """
<node><interface name="org.freedesktop.Notifications">
  <method name="Notify">
    <arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/>
    <arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="as" direction="in"/>
    <arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="out"/>
  </method>
  <method name="CloseNotification"><arg type="u" direction="in"/></method>
  <method name="GetCapabilities"><arg type="as" direction="out"/></method>
  <method name="GetServerInformation">
    <arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/><arg type="s" direction="out"/>
  </method>
  <signal name="ActionInvoked"><arg type="u"/><arg type="s"/></signal>
  <signal name="NotificationClosed"><arg type="u"/><arg type="u"/></signal>
</interface></node>
"""
PATH = "/org/freedesktop/Notifications"
IFACE = "org.freedesktop.Notifications"
answer = os.environ.get("SIDELANE_LAB_ANSWER", "allow-once")
log = os.path.join(os.environ.get("SIDELANE_LAB_WORK", tempfile.gettempdir()), "notifications.log")
state = {"next": 1}


def emit(conn, sender, name, args):
    # Like Plasma, require the Notify sender to stay connected: a separate listener must not work.
    conn.emit_signal(sender, PATH, IFACE, name, args)
    return False


def on_call(conn, sender, path, iface, method, params, inv):
    if method == "Notify":
        nid = state["next"]
        state["next"] += 1
        app, _replaces, _icon, summary, body, actions, _hints, _timeout = params.unpack()
        try:
            with open(log, "a", encoding="utf-8") as f:
                f.write(f"{nid}\t{summary}\t{body!r}\t{actions!r}\n")
        except OSError as e:  # the log is a test aid: never let it break the fake service
            print(f"fake_notifyd: cannot write {log}: {e}", file=sys.stderr, flush=True)
        inv.return_value(GLib.Variant("(u)", (nid,)))
        if answer != "none" and answer in actions[0::2]:
            # Unrelated and unknown actions must not grant access.
            GLib.timeout_add(100, emit, conn, sender, "ActionInvoked", GLib.Variant("(us)", (nid + 99, "allow-always")))
            GLib.timeout_add(150, emit, conn, sender, "ActionInvoked", GLib.Variant("(us)", (nid, "unknown")))
            GLib.timeout_add(300, emit, conn, sender, "ActionInvoked", GLib.Variant("(us)", (nid, answer)))
        elif answer == "close":
            GLib.timeout_add(200, emit, conn, sender, "NotificationClosed", GLib.Variant("(uu)", (nid, 2)))
    elif method == "CloseNotification":
        inv.return_value(None)
        (nid,) = params.unpack()
        emit(conn, sender, "NotificationClosed", GLib.Variant("(uu)", (nid, 3)))
    elif method == "GetCapabilities":
        inv.return_value(GLib.Variant("(as)", (["actions", "body"],)))
    else:
        inv.return_value(GLib.Variant("(ssss)", ("sidelane-lab", "sidelane", "1", "1.2")))


def main():
    info = Gio.DBusNodeInfo.new_for_xml(XML)
    conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    conn.register_object(PATH, info.interfaces[0], on_call, None, None)
    Gio.bus_own_name_on_connection(conn, IFACE, Gio.BusNameOwnerFlags.REPLACE, None, lambda *a: sys.exit(1))
    print("ready", flush=True)
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
