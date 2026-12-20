#!/usr/bin/env python3
# pyright: reportMissingImports=false
"""Focus-safety probe for native toolkits (GTK 3 test app, Qt via kdialog): text entry and button actions.

Safe = the action took effect AND the target window did not become active while the user's window
(LAB-USER) held focus. Results are JSON lines on stdout.
"""
import json
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

S = Atspi.StateType


def log(**kw):
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def frames():
    desk = Atspi.get_desktop(0)
    for i in range(desk.get_child_count()):
        app = desk.get_child_at_index(i)
        if app is None:
            continue
        for j in range(app.get_child_count()):
            w = app.get_child_at_index(j)
            if w is not None and w.get_role() in (Atspi.Role.FRAME, Atspi.Role.WINDOW, Atspi.Role.DIALOG):
                yield app, w


def find_frame(pred):
    for _ in range(100):
        for app, w in frames():
            if pred(app, w):
                return w
        time.sleep(0.1)
    return None


def find(acc, pred, depth=0):
    if acc is None or depth > 40:
        return None
    if pred(acc):
        return acc
    for i in range(acc.get_child_count()):
        r = find(acc.get_child_at_index(i), pred, depth + 1)
        if r is not None:
            return r
    return None


def text(acc):
    t = acc.get_text_iface()
    if t is None:
        return None
    return Atspi.Text.get_text(t, 0, Atspi.Text.get_character_count(t))


def active(w):
    try:
        return w.get_state_set().contains(S.ACTIVE)
    except Exception:  # noqa: BLE001 - the window may have been closed by the action
        return False


def gone(w):
    try:
        return w.get_state_set().contains(S.DEFUNCT) or not w.get_state_set().contains(S.SHOWING)
    except Exception:  # noqa: BLE001
        return True


def probe(label, win, user, phase):
    if win is None:
        log(target=label, fatal="window not found")
        return
    entry = find(win, lambda a: a.get_role() in (Atspi.Role.ENTRY, Atspi.Role.TEXT) and a.get_editable_text_iface() is not None)
    button = find(win, lambda a: a.get_role() == Atspi.Role.PUSH_BUTTON and a.get_action_iface() is not None
                  and (a.get_name() or "") in ("press me", "Cancel", "取消", "&Cancel"))
    log(target=label, entry=entry is not None, button=(button.get_name() if button else None),
        entryInterfaces=list(entry.get_interfaces()) if entry else None)

    def check(method, act, effect):
        t0 = win.get_name()
        before = (active(win), active(user))
        err = None
        try:
            act()
        except Exception as e:  # noqa: BLE001
            err = str(e)
        time.sleep(0.4)
        quick = active(win)
        time.sleep(0.8)
        try:
            eff = effect()
        except Exception as e:  # noqa: BLE001
            eff = f"error: {e}"
        log(target=label, method=method, userHadFocus=before[1] and not before[0],
            ACTIVATED=(quick and not before[0]) or (active(win) and not before[0]), userStillActive=active(user),
            effect=eff, titleBefore=t0, error=err)

    if phase == "safe":
        for rnd in (1, 2):
            if entry is not None:
                want = f"张三{rnd}"
                check("EditableText.set_text_contents",
                      lambda want=want: Atspi.EditableText.set_text_contents(entry.get_editable_text_iface(), want),
                      lambda want=want: text(entry) == want)
            if button is not None and label == "gtk3":
                check("Action.do_action (button)", lambda: Atspi.Action.do_action(button.get_action_iface(), 0),
                      lambda rnd=rnd: f"clicks={rnd}" in (win.get_name() or ""))
        if button is not None and label != "gtk3":  # closes the dialog: run once, last
            check("Action.do_action (button, closes dialog)", lambda: Atspi.Action.do_action(button.get_action_iface(), 0),
                  lambda: gone(win))
    elif entry is not None:
        # Control: the strongest focus request. Expected to activate; it must stay out of the helper.
        check("Component.grab_focus (entry)", lambda: Atspi.Component.grab_focus(entry.get_component_iface()), lambda: None)


def main():
    user = find_frame(lambda app, w: (w.get_name() or "").startswith("LAB-USER"))
    gtk = find_frame(lambda app, w: (w.get_name() or "").startswith("GTKLAB"))
    qt = find_frame(lambda app, w: (app.get_name() or "").lower().startswith("kdialog"))
    log(setup="ok", user=user is not None, userActive=user is not None and active(user))
    if user is None:
        return
    probe("gtk3", gtk, user, "safe")
    probe("qt (kdialog)", qt, user, "safe")
    probe("gtk3", gtk, user, "control")


main()
