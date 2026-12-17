#!/usr/bin/env python3
# pyright: reportMissingImports=false
"""GTK 3 lab target: an entry and a button; state (clicks, entry text, window active) mirrored into the title."""
import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk  # noqa: E402

state = {"clicks": 0, "activations": 0}
win = Gtk.Window(title="GTKLAB init")
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
entry = Gtk.Entry()
entry.get_accessible().set_name("GtkName")
button = Gtk.Button(label="press me")
button.connect("clicked", lambda *_: state.__setitem__("clicks", state["clicks"] + 1))
box.add(entry)
box.add(button)
win.add(box)


def on_active(*_):
    if win.is_active():
        state["activations"] += 1


win.connect("notify::is-active", on_active)


def tick():
    win.set_title(f"GTKLAB clicks={state['clicks']} value={entry.get_text()} active={int(win.is_active())} acts={state['activations']}")
    return True


GLib.timeout_add(100, tick)
win.connect("destroy", Gtk.main_quit)
win.show_all()
Gtk.main()
