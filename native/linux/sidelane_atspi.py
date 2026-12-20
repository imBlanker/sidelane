#!/usr/bin/env python3
# pyright: reportMissingImports=false
# (Linux-only: python-gobject / AT-SPI are not installed where this file may be type-checked.)
"""Sidelane native helper for Linux (AT-SPI 2).

Drives accessible applications in the background through AT-SPI *actions* (Action.do_action,
EditableText.set_text_contents, Value.set_current_value). These are delivered over D-Bus to the
application and do not synthesize input, so the user's pointer and keyboard are untouched.
Only explicitly launched Xwayland processes may use the separate window-local text transport.
Whether a given toolkit activates its window in response is measured by native/linux/lab.

Protocol: one JSON object per line on stdin -> one JSON object per line on stdout (see
src/native/protocol.ts for the shapes). Requires python-gobject and at-spi2-core.
"""
import json
import os
import subprocess
import sys
import time

import gi
import sidelane_xwayland as xw

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

S = Atspi.StateType
R = Atspi.Role

DOCUMENT_ROLES = {R.DOCUMENT_WEB, R.DOCUMENT_FRAME, R.DOCUMENT_TEXT, R.DOCUMENT_EMAIL}
WINDOW_ROLES = {R.FRAME, R.WINDOW, R.DIALOG, R.ALERT, R.FILE_CHOOSER}
ROLE_MAP = {
    R.PUSH_BUTTON: "button", R.TOGGLE_BUTTON: "button", R.LINK: "link", R.CHECK_BOX: "checkbox",
    R.CHECK_MENU_ITEM: "checkbox", R.RADIO_BUTTON: "radio", R.RADIO_MENU_ITEM: "radio",
    R.LIST_ITEM: "listitem", R.MENU_ITEM: "menuitem", R.PAGE_TAB: "tab", R.TREE_ITEM: "treeitem",
    R.IMAGE: "img", R.SLIDER: "slider", R.COMBO_BOX: "combobox", R.ENTRY: "textbox",
    R.PASSWORD_TEXT: "textbox", R.SPIN_BUTTON: "textbox", R.TEXT: "text", R.STATIC: "text",
    R.LABEL: "text", R.PARAGRAPH: "text", R.HEADING: "text", R.CAPTION: "text",
}
# Accessible action names (normalized: lowercase letters only) that activate an element, in order of
# preference. Focus actions (Qt "SetFocus", ...) are never used: the lab shows focus requests activate
# the window (GTK) - and there is deliberately no "first action" fallback.
CLICK_ACTIONS = ("click", "press", "jump", "toggle", "select", "open", "activate", "clickancestor")
NEVER_ACTIONS = {"setfocus", "focus", "grabfocus", "showcontextmenu", "showmenu", "contextmenu"}
EMBEDDED = "\ufffc"


def out(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def call(fn, *args):
    """Call an AT-SPI method; None if the object died meanwhile."""
    try:
        return fn(*args)
    except Exception:  # noqa: BLE001
        return None


def safe(fn, default=None):
    try:
        return fn()
    except Exception:  # noqa: BLE001 - accessibility calls fail randomly on dying objects
        return default


# ------------------------------------------------------------------------------------- windows

def top_windows():
    """Yield (id, app_name, pid, window accessible) for every top-level window."""
    desktop = Atspi.get_desktop(0)
    for i in range(safe(desktop.get_child_count, 0)):
        app = call(desktop.get_child_at_index, i)
        if app is None:
            continue
        pid = safe(app.get_process_id, 0)
        app_name = safe(app.get_name, "") or ""
        for j in range(safe(app.get_child_count, 0)):
            win = call(app.get_child_at_index, j)
            if win is None or safe(win.get_role) not in WINDOW_ROLES:
                continue
            # The AT-SPI object path is unique per application connection and not reused while it lives.
            yield f"{pid}:{safe(lambda win=win: win.path, j)}", app_name, pid, win


def states_of(acc):
    ss = safe(acc.get_state_set)
    return (lambda st: bool(ss and ss.contains(st)))


def window_info(wid, app_name, pid, win):
    has = states_of(win)
    return {"id": wid, "title": safe(win.get_name, "") or "", "app": app_name, "pid": pid,
            "minimized": has(S.ICONIFIED)}


def find_window(wid):
    for cand, _app, _pid, win in top_windows():
        if cand == wid:
            return win
    raise RuntimeError(f"window {wid} no longer exists")


def active_window_id():
    for wid, _app, _pid, win in top_windows():
        if states_of(win)(S.ACTIVE):
            return wid
    return None


# ------------------------------------------------------------------------------------- tree

def text_of(acc):
    t = safe(acc.get_text_iface)
    if t is None:
        return ""
    n = safe(lambda: Atspi.Text.get_character_count(t), 0)
    return (safe(lambda: Atspi.Text.get_text(t, 0, n), "") or "").replace(EMBEDDED, " ").strip()


def editor_text(acc, depth=0):
    """Exact plain text, including spaces. Chromium may expose a single embedded paragraph.

    Never treat an unreadable subtree, a second paragraph or an attachment as an empty draft.
    """
    if depth > 4 or acc.get_role() == R.PASSWORD_TEXT:
        raise xw.Refused('unsupported or protected editor')
    t = acc.get_text_iface()
    if t is None:
        raise xw.Refused('editor has no readable text')
    length = Atspi.Text.get_character_count(t)
    if length < 0 or length > 4096:
        raise xw.Refused('cannot verify editor length')
    raw = Atspi.Text.get_text(t, 0, length)
    if raw is None or len(raw) != length:
        raise xw.ReadPending('incomplete editor text')
    count = acc.get_child_count()
    if count == 0:
        # A contenteditable with only a trailing layout break is visually empty.
        if raw == '\n' and 'ProseMirror-trailingBreak' in acc.get_attributes().get('class', '').split():
            return ''
        if EMBEDDED in raw:
            raise xw.Refused('unresolved embedded object')
        return raw
    if count != 1:
        raise xw.Refused('not a single plain text editor')
    child = acc.get_child_at_index(0)
    if child.get_role() not in (R.PARAGRAPH, R.STATIC, R.TEXT, R.SECTION):
        raise xw.Refused('non-text editor content')
    nested = editor_text(child, depth + 1)
    if raw != nested and raw != EMBEDDED and not (raw == '\n' and not nested):
        raise xw.ReadPending('ambiguous editor contents')
    return nested


def value_of(acc, role):
    if role in (R.ENTRY, R.PASSWORD_TEXT, R.SPIN_BUTTON, R.COMBO_BOX) or states_of(acc)(S.EDITABLE):
        txt = text_of(acc)
        if role != R.PASSWORD_TEXT and states_of(acc)(S.EDITABLE) and not txt:
            txt = safe(lambda: editor_text(acc), txt)
        if txt or role != R.SPIN_BUTTON:
            return txt
    v = safe(acc.get_value_iface)
    if v is not None:
        cur = safe(lambda: Atspi.Value.get_current_value(v))
        if cur is not None:
            return f"{cur:g}"
    return ""


def focused_editor(acc, role, has):
    return (role not in DOCUMENT_ROLES | {R.PASSWORD_TEXT, R.SPIN_BUTTON}
            and all(has(s) for s in (S.EDITABLE, S.FOCUSABLE, S.FOCUSED, S.ENABLED, S.SHOWING, S.VISIBLE))
            and not has(S.READ_ONLY) and not has(S.DEFUNCT) and acc.get_attributes().get('type') != 'password')


def normalize(acc, path, depth, xw_pid=None, in_editor=False):
    role = safe(acc.get_role, R.UNKNOWN)
    has = states_of(acc)
    name = safe(acc.get_name, "") or ""
    editable = has(S.EDITABLE) and role not in DOCUMENT_ROLES
    # Chromium propagates EDITABLE to paragraph/text runs, including a zero-width trailing break.
    # Keep their paths intact but don't publish extra targets. Independent controls start a new scope.
    run = (in_editor and editable and role in (R.PARAGRAPH, R.STATIC, R.TEXT, R.SECTION)
           and not has(S.FOCUSABLE) and not has(S.FOCUSED))
    focused = (xw_pid is not None and editable and getattr(acc, 'path', None)
               and safe(lambda: focused_editor(acc, role, has) and acc.get_process_id() == xw_pid, False))
    if run:
        kind = "other"
    elif role in DOCUMENT_ROLES:
        kind = "document"
    elif editable or role in (R.ENTRY, R.PASSWORD_TEXT, R.SPIN_BUTTON):
        kind = "textbox"
    else:
        kind = ROLE_MAP.get(role, "other")
    if kind in ("text", "other") and not name and not run:
        # ATK puts visible text in the Text interface of containers (paragraph, section, div...).
        own = text_of(acc)
        if own and safe(acc.get_child_count, 0) == 0:
            kind, name = "text", own
    value = safe(lambda: editor_text(acc)) if focused else None
    if value is None:
        value = value_of(acc, role) if kind in ("textbox", "combobox", "slider") else ""
    return {
        "ref": path, "depth": depth, "role": kind, "name": name,
        **({"objectId": acc.path} if editable and not run and getattr(acc, 'path', None) else {}),
        "value": value,
        "states": {
            **({"internallyFocused": True} if focused else {}),
            "invisible": not has(S.VISIBLE),
            "offscreen": has(S.VISIBLE) and not has(S.SHOWING),
            "disabled": not (has(S.ENABLED) or has(S.SENSITIVE)),
            "checked": has(S.CHECKED),
            "selected": has(S.SELECTED),
            "readonly": kind == "textbox" and (has(S.READ_ONLY) or not has(S.EDITABLE)) and role != R.SPIN_BUTTON,
            "protected": role == R.PASSWORD_TEXT,
        },
    }


def walk(acc, path, depth, nodes, max_nodes, xw_pid=None, in_editor=False):
    if len(nodes) >= max_nodes or depth > 80:
        return
    node = normalize(acc, path, depth, xw_pid, in_editor)
    nodes.append(node)
    in_editor = node['states'].get('internallyFocused', False) or (in_editor and node['role'] in ('other', 'text'))
    for i in range(safe(acc.get_child_count, 0)):
        child = call(acc.get_child_at_index, i)
        if child is not None:
            walk(child, f"{path}.{i}" if path else str(i), depth + 1, nodes, max_nodes, xw_pid, in_editor)


def resolve(win, path, expect):
    acc = win
    if path:
        for part in path.split("."):
            i = int(part)
            if i >= safe(acc.get_child_count, 0):
                raise RuntimeError("STALE: the element is gone (the window changed). Take a new snapshot.")
            acc = acc.get_child_at_index(i)
    if expect:
        if expect.get('objectId') and getattr(acc, 'path', None) != expect['objectId']:
            raise RuntimeError('STALE: the editor was replaced. Take a new snapshot.')
        node = normalize(acc, path, 0)
        if expect.get("role") and node["role"] != expect["role"]:
            raise RuntimeError("STALE: the element at this ref changed (role). Take a new snapshot.")
        if expect.get("name") is not None and node["name"] != expect["name"]:
            raise RuntimeError("STALE: the element at this ref changed (name). Take a new snapshot.")
    return acc


# ------------------------------------------------------------------------------------- actions

def idle_ms():
    """Session idle time (user input) from the desktop's screensaver service; None if unknown."""
    try:
        r = subprocess.run(
            ["gdbus", "call", "--session", "--dest", "org.freedesktop.ScreenSaver", "--object-path",
             "/org/freedesktop/ScreenSaver", "--method", "org.freedesktop.ScreenSaver.GetSessionIdleTime"],
            capture_output=True, text=True, timeout=2)
        val = int(r.stdout.strip().strip("(),").split()[-1].rstrip(","))
        return val  # KDE reports milliseconds
    except Exception:  # noqa: BLE001
        return None


def guarded(wid, act):
    before = active_window_id()
    idle0 = idle_ms()
    t0 = time.monotonic()
    backend = act()
    time.sleep(0.25)
    after = active_window_id()
    idle1 = idle_ms()
    elapsed = (time.monotonic() - t0) * 1000
    user_input = idle0 is not None and idle1 is not None and idle1 < elapsed + 50 and idle1 < idle0
    activated = after == wid and before != wid and not user_input
    result: dict = {"guard": {
        "targetActivated": activated, "userInputDuring": user_input, "restored": False,
        "detail": "Wayland does not let clients give focus back" if activated else None,
    }}
    if backend == 'xwayland':
        if before != after or not after:
            raise RuntimeError('XWAYLAND_STOP: foreground changed. Inspect the draft.')
        result['inputBackend'] = backend
    return result


def do_click(acc):
    node = acc
    for _ in range(12):  # this element, else the nearest ancestor that can be activated
        a = safe(node.get_action_iface)
        if a is not None:
            n = safe(lambda a=a: Atspi.Action.get_n_actions(a), 0)
            names = ["".join(ch for ch in (call(Atspi.Action.get_action_name, a, k) or "").lower() if ch.isalpha())
                     for k in range(n)]
            for want in CLICK_ACTIONS:
                if want in names and want not in NEVER_ACTIONS:
                    Atspi.Action.do_action(a, names.index(want))
                    return
        node = safe(node.get_parent)
        if node is None or safe(node.get_role) in WINDOW_ROLES:
            break
    raise RuntimeError("this element (and its ancestors) offers no accessible action")


def xwayland_value(win, req):
    pid = win.get_process_id()
    if not xw.registered(pid):
        raise RuntimeError('this app does not allow setting text through accessibility. Use browser_* for web '
                           'pages or ask the user to type. Experimental Xwayland typing requires the user to '
                           'launch the app with sidelane xwayland from their desktop.')
    expect = req.get('expect') or {}
    if (win.get_toolkit_name() != 'Chromium' or expect.get('role') != 'textbox'
            or 'name' not in expect or not expect.get('objectId')):
        raise xw.Refused('only snapshotted Chromium/Electron textboxes are supported')
    size = tuple(require_extents(win)[2:])
    windows = [candidate for candidate, _, owner, frame in top_windows() if owner == pid
               and tuple(require_extents(frame)[2:]) == size]
    if windows != [req['windowId']] or min(size) <= 0:
        raise xw.Refused('ambiguous accessibility window')
    foreground = active_window_id()
    if not foreground or foreground.startswith(f'{pid}:') or states_of(win)(S.ICONIFIED):
        raise xw.Refused('need a visible background window and a known foreground app')

    front = find_window(foreground)

    def read_editor():
        front.clear_cache()
        if not states_of(front)(S.ACTIVE):
            raise xw.Refused('the foreground application changed')
        live = resolve(win, req['ref'], None)
        live.clear_cache()
        has = states_of(live)
        if (live.path != expect['objectId'] or live.get_name() != expect['name'] or live.get_process_id() != pid
                or not focused_editor(live, live.get_role(), has)):
            raise xw.Refused('need the same visible, editable, internally focused non-password textbox')
        return editor_text(live)

    xw.type_empty(pid, size, req['value'], read_editor)
    if active_window_id() != foreground:
        raise RuntimeError('XWAYLAND_STOP: foreground changed. Check the draft before continuing.')


def do_set_value(win, acc, req):
    value = req['value']
    if acc.get_role() == R.PASSWORD_TEXT or states_of(acc)(S.READ_ONLY):
        raise RuntimeError('refused protected or read-only field')
    e = acc.get_editable_text_iface()
    if e is not None:
        if not Atspi.EditableText.set_text_contents(e, value):
            raise RuntimeError('the app refused the accessibility edit')
        return
    v = acc.get_value_iface()
    if v is not None:
        Atspi.Value.set_current_value(v, float(value))
        return
    # Missing capability only. Never retry a rejected or partially successful native write.
    if 'EditableText' in acc.get_interfaces():
        raise RuntimeError('accessibility editor unavailable')
    xwayland_value(win, req)
    return 'xwayland'


# ------------------------------------------------------------------------------------- scrolling
# AT-SPI Component.scroll_to / scroll_to_point (same semantics as IAccessible2 on Windows): the app
# scrolls its own containers; no pointer, no focus, works on minimized or covered windows.
SCROLL_TYPE = {"top": 2, "bottom": 3, "left": 4, "right": 5, "nearest": 6}  # Atspi.ScrollType
WINDOW_COORDS = 1  # Atspi.CoordType.WINDOW (Wayland gives no global coordinates)


def extents(acc):
    c = safe(acc.get_component_iface)
    if c is None:
        return None
    e = safe(lambda: Atspi.Component.get_extents(c, WINDOW_COORDS))
    return None if e is None else [e.x, e.y, e.width, e.height]


def require_extents(acc):
    e = extents(acc)
    if e is None:
        raise RuntimeError("UNSUPPORTED: this element reports no position (no Component interface)")
    return e


def settle(acc, before=None):
    """Positions are refreshed asynchronously after a scroll: wait until they stop changing."""
    time.sleep(0.35)
    last, stable = require_extents(acc), 0
    for _ in range(20):
        if stable >= 3:
            break
        time.sleep(0.12)
        now = require_extents(acc)
        stable = stable + 1 if now == last else 0
        last = now
    return last

def component(acc):
    c = safe(acc.get_component_iface)
    if c is None:
        raise RuntimeError("UNSUPPORTED: this element cannot be scrolled to (no Component interface)")
    return c


def scroll_into_view(acc, align):
    before = require_extents(acc)
    if not Atspi.Component.scroll_to(component(acc), SCROLL_TYPE.get(align, 6)):
        raise RuntimeError("UNSUPPORTED: the app refused to scroll this element into view")
    return {"rect": settle(acc, before)}


def scroll_to_point(acc, x, y):
    if not Atspi.Component.scroll_to_point(component(acc), WINDOW_COORDS, int(x), int(y)):
        raise RuntimeError("UNSUPPORTED: the app refused to scroll")


def pick(win, path, item):
    """Turn a picker column so the item sits on the selection row (middle of the column's viewport)."""
    r = require_extents(item)
    if r[3] <= 0:
        raise RuntimeError("the item has no size")
    parts = path.split(".") if path else []
    vp_node = None
    for i in range(len(parts) - 1, -1, -1):
        anc = resolve(win, ".".join(parts[:i]), None)
        a = extents(anc)
        if a and r[3] * 2.5 <= a[3] <= r[3] * 15 and a[2] >= r[2] * 0.5:
            vp_node = anc
            break
    if vp_node is None:
        raise RuntimeError("no picker column found around this item (is it a scroll-wheel picker?)")
    Atspi.Component.scroll_to(component(item), 6)
    r, vp = settle(item), settle(vp_node)
    off = 0
    for _ in range(3):
        off = (r[1] + r[3] // 2) - (vp[1] + vp[3] // 2)
        if abs(off) <= max(2, r[3] // 2):
            break
        scroll_to_point(item, r[0], r[1] - off)
        r, vp = settle(item), settle(vp_node)
    off = (r[1] + r[3] // 2) - (vp[1] + vp[3] // 2)
    return {"centered": abs(off) <= max(2, r[3] // 2), "offsetPx": off}


def scroll_by(win, area_path, direction, pages):
    """Move a visible element as shallow as possible under the scroll area by ~pages viewports."""
    area = resolve(win, area_path, None) if area_path else page_area(win)[1]
    base = area_path if area_path else page_area(win)[0]
    vp = require_extents(area)
    if vp[2] <= 0 or vp[3] <= 0:
        raise RuntimeError("the scroll area has no size")
    vertical = direction in ("up", "down")
    forward = direction in ("down", "right")
    size = vp[3] if vertical else vp[2]
    delta = int(pages * size * 0.85)
    nodes = []
    walk(area, base, len(base.split(".")) if base else 0, nodes, 3000)
    best, best_depth = None, 10 ** 9
    for n in nodes:
        if not n["ref"] or n["ref"] == base:
            continue
        acc = resolve(win, n["ref"], None)
        e = extents(acc)
        if not e or e[2] <= 0 or e[3] <= 0 or (e[3] if vertical else e[2]) >= size:
            continue
        if not (e[0] < vp[0] + vp[2] and e[0] + e[2] > vp[0] and e[1] < vp[1] + vp[3] and e[1] + e[3] > vp[1]):
            continue
        depth = n["depth"]
        if depth < best_depth:
            best, best_depth = (acc, e), depth
    if best is None:
        return {"moved": False, "reason": "nothing visible to scroll by"}
    acc, e = best
    nx = e[0] if vertical else e[0] + (-delta if forward else delta)
    ny = e[1] + (-delta if forward else delta) if vertical else e[1]
    scroll_to_point(acc, nx, ny)
    after = settle(acc, e)
    moved = (e[1] - after[1]) if vertical else (e[0] - after[0])
    return {"moved": moved != 0, "pixels": moved}


def page_area(win):
    """(path, accessible) of the web document / main scroll area, else the window."""
    nodes = []
    walk(win, "", 0, nodes, 400)
    for n in nodes:
        if n["role"] == "document":
            return n["ref"], resolve(win, n["ref"], None)
    return "", win


def do_scroll(win, req):
    kind = req.get("kind", "intoView")
    if kind == "intoView":
        return scroll_into_view(resolve(win, req["ref"], req.get("expect")), req.get("align", "nearest"))
    if kind == "pick":
        return pick(win, req["ref"], resolve(win, req["ref"], req.get("expect")))
    if kind == "by":
        if req.get("ref"):
            resolve(win, req["ref"], req.get("expect"))  # still the same scroll area?
        return scroll_by(win, req.get("ref") or "", req["direction"], float(req.get("pages") or 1))
    raise RuntimeError(f"unknown scroll kind {kind}")


def diagnose():
    """Explain why applications may be invisible to AT-SPI."""
    try:
        r = subprocess.run(["busctl", "--user", "get-property", "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Status",
                            "IsEnabled"], capture_output=True, text=True, timeout=3)
        enabled = r.stdout.strip().endswith("true")
    except Exception:  # noqa: BLE001
        return None
    if enabled:
        return None
    return ("Desktop accessibility is switched off (org.a11y.Status.IsEnabled=false), so most apps (Qt/KDE, "
            "Chromium/Electron) do not publish their UI. Ask the user to enable it (KDE: System Settings > "
            "Accessibility, or: busctl --user set-property org.a11y.Bus /org/a11y/bus org.a11y.Status IsEnabled b "
            "true) and then restart the app to be driven.")


# ------------------------------------------------------------------------------------- main

def handle(req):
    cmd = req["cmd"]
    if cmd == "windows":
        q = (req.get("query") or "").lower()
        return [window_info(*w) for w in top_windows() if q in (safe(w[3].get_name, "") or "").lower()]
    if cmd == "focusState":
        return {"activeWindowId": active_window_id()}
    if cmd == "coverage":
        win = find_window(req["windowId"])
        # Wayland gives clients no global window geometry: overlap cannot be measured.
        return {"minimized": states_of(win)(S.ICONIFIED), "coveredPercent": None, "coveredBy": []}
    if cmd == "snapshot":
        win = find_window(req["windowId"])
        nodes = []
        pid = safe(win.get_process_id)
        xw_pid = pid if pid and xw.registered(pid) and safe(win.get_toolkit_name) == 'Chromium' else None
        walk(win, "", 0, nodes, int(req.get("maxNodes", 4000)), xw_pid)
        return {"title": safe(win.get_name, "") or "", "nodes": nodes}
    if cmd == "click":
        win = find_window(req["windowId"])
        acc = resolve(win, req["ref"], req.get("expect"))
        return guarded(req["windowId"], lambda: do_click(acc))
    if cmd == "setValue":
        win = find_window(req["windowId"])
        acc = resolve(win, req["ref"], req.get("expect"))
        return guarded(req["windowId"], lambda: do_set_value(win, acc, req))
    if cmd == "scroll":
        win = find_window(req["windowId"])
        detail = {}

        def act():
            detail.update(do_scroll(win, req))

        result = guarded(req["windowId"], act)
        result["detail"] = detail
        return result
    if cmd == "readValue":
        acc = resolve(find_window(req["windowId"]), req["ref"], None)
        if xw.registered(acc.get_process_id()) and acc.get_toolkit_name() == 'Chromium':
            return editor_text(acc)
        return value_of(acc, safe(acc.get_role, R.UNKNOWN))
    if cmd == "diagnose":
        return diagnose()
    if cmd == "screenshot":
        raise RuntimeError("background window screenshots are not available on Wayland without user consent; "
                           "use desktop_snapshot")
    raise RuntimeError(f"unknown cmd {cmd}")


def main():
    out({"ready": True, "pid": os.getpid()})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            out({"id": rid, "ok": True, "result": handle(req)})
        except Exception as e:  # noqa: BLE001
            out({"id": rid, "ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
