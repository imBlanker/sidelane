#!/usr/bin/env python3
# pyright: reportMissingImports=false
# (Linux-only: python-gobject / AT-SPI are not installed where this file may be type-checked.)
"""Focus-safety probe: run each AT-SPI action on the target window and check whether it got activated.

Activation is detected two ways: the AT-SPI ACTIVE state of the target frame, and the page's own
document.hasFocus()/focus-event counter mirrored into its title. A method is safe only if neither
moves while the user's window (LAB-USER) keeps focus. Results are JSON lines on stdout.
"""
import json
import sys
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
            if w is not None and w.get_role() in (Atspi.Role.FRAME, Atspi.Role.WINDOW):
                yield w


def find_frame(prefix):
    for _ in range(100):
        for w in frames():
            if (w.get_name() or "").startswith(prefix):
                return w
        time.sleep(0.1)
    raise SystemExit(json.dumps({"fatal": f"window {prefix!r} not found", "have": [f.get_name() for f in frames()]}))


def find(acc, pred, depth=0):
    if depth > 40 or acc is None:
        return None
    if pred(acc):
        return acc
    for i in range(acc.get_child_count()):
        r = find(acc.get_child_at_index(i), pred, depth + 1)
        if r is not None:
            return r
    return None


def by_name(root, name, roles=None):
    return find(root, lambda a: (a.get_name() or "") == name and (roles is None or a.get_role() in roles))


def text_node(root, text):
    def has_text(a):
        t = a.get_text_iface()
        if t is None:
            return False
        n = Atspi.Text.get_character_count(t)
        return text in (Atspi.Text.get_text(t, 0, n) or "")
    # innermost match
    node = find(root, has_text)
    while node is not None:
        inner = None
        for i in range(node.get_child_count()):
            c = node.get_child_at_index(i)
            if c is not None and has_text(c):
                inner = c
                break
        if inner is None:
            return node
        node = inner
    return None


def actions(acc):
    a = acc.get_action_iface()
    if a is None:
        return a, []
    return a, [Atspi.Action.get_action_name(a, k) for k in range(Atspi.Action.get_n_actions(a))]


def active(w):
    return w.get_state_set().contains(S.ACTIVE)


def fe(title):
    try:
        return int(title.split(" fe=")[1].split(" ")[0])
    except (IndexError, ValueError):
        return -1


def run(name, target, user, act):
    t0 = target.get_name() or ""
    before = (active(target), active(user))
    err = None
    try:
        act()
    except Exception as e:  # noqa: BLE001
        err = str(e)
    time.sleep(0.3)
    quick = (active(target), target.get_name() or "")
    time.sleep(0.9)
    t1 = target.get_name() or ""
    activated = (quick[0] and not before[0]) or fe(t1) > fe(t0) or (" hf=0" in t0 and " hf=1" in quick[1])
    log(method=name, userHadFocus=before[1] and not before[0], ACTIVATED=activated, before=t0, after=t1, error=err)


def main():
    target = find_frame("LAB ")
    user = find_frame("LAB-USER")
    log(setup="ok", targetActive=active(target), userActive=active(user))
    time.sleep(1)

    btn = by_name(target, "real button", (Atspi.Role.PUSH_BUTTON, Atspi.Role.BUTTON) if hasattr(Atspi.Role, "BUTTON") else (Atspi.Role.PUSH_BUTTON,))
    entry = find(target, lambda a: a.get_role() == Atspi.Role.ENTRY)
    div_text = text_node(target, "div with onclick")
    tap_text = text_node(target, "tap target")
    for label, node in (("button", btn), ("entry", entry), ("div text", div_text), ("tap text", tap_text)):
        log(element=label, found=node is not None, role=node.get_role_name() if node else None,
            actions=actions(node)[1] if node else None)

    def do(node, prefer=("click", "press", "activate", "jump")):
        a, names = actions(node)
        cur = node
        while not names and cur is not None:  # nearest ancestor offering an action (like the helper)
            cur = cur.get_parent()
            if cur is None:
                break
            a, names = actions(cur)
        for want in prefer:
            if want in names:
                return Atspi.Action.do_action(a, names.index(want))
        if names:
            return Atspi.Action.do_action(a, 0)
        raise RuntimeError("no action")

    if entry is None or btn is None or div_text is None or tap_text is None:
        log(fatal="lab page elements not found through AT-SPI")
        return
    log(entryInterfaces=list(entry.get_interfaces()))

    ent = entry  # narrowed: not None

    def set_text(value):
        e = ent.get_editable_text_iface()
        if e is None:
            raise RuntimeError("entry has no EditableText interface")
        return Atspi.EditableText.set_text_contents(e, value)

    def grab_focus():
        c = ent.get_component_iface()
        if c is None:
            raise RuntimeError("entry has no Component interface")
        return Atspi.Component.grab_focus(c)

    for rnd in (1, 2):
        run("control: nothing", target, user, lambda: None)
        run("Action.do_action (button)", target, user, lambda: do(btn))
        run("Action.do_action (div onclick text)", target, user, lambda: do(div_text))
        run("Action.do_action (tap target text)", target, user, lambda: do(tap_text))
        run("EditableText.set_text_contents (entry)", target, user, lambda: set_text(f"张三{rnd}"))
        run("Component.grab_focus (entry; strongest focus request)", target, user, grab_focus)


main()
