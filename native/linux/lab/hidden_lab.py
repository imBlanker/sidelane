#!/usr/bin/env python3
# pyright: reportMissingImports=false
"""Lab: do AT-SPI actions still work when the target window is MINIMIZED or fully COVERED?

Runs inside lab_env.sh (private D-Bus session + nested kwin_wayland). Windows are minimized / covered
through KWin scripting on the PRIVATE session bus only. Results are JSON lines.
"""
import json
import subprocess
import tempfile
import time
from pathlib import Path

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

S = Atspi.StateType


def log(**kw):
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def kwin_script(js):
    """Run a KWin script in the nested compositor (private session bus)."""
    with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False) as f:
        f.write(js)
        path = f.name
    name = f"sl{int(time.time() * 1000)}"
    out = subprocess.run(["gdbus", "call", "--session", "--dest", "org.kde.KWin", "--object-path", "/Scripting",
                          "--method", "org.kde.kwin.Scripting.loadScript", path, name], capture_output=True, text=True)
    sid = out.stdout.strip().strip("()").rstrip(",")
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.kde.KWin", "--object-path", f"/Scripting/Script{sid}",
                    "--method", "org.kde.kwin.Script.run"], capture_output=True, text=True)
    time.sleep(0.6)
    subprocess.run(["gdbus", "call", "--session", "--dest", "org.kde.KWin", "--object-path", "/Scripting",
                    "--method", "org.kde.kwin.Scripting.unloadScript", name], capture_output=True, text=True)
    Path(path).unlink(missing_ok=True)
    return out.stdout.strip() or out.stderr.strip()


def set_minimized(prefix, value):
    return kwin_script(
        f"for (const w of workspace.windowList()) {{ if (w.caption.startsWith({json.dumps(prefix)})) "
        f"w.minimized = {'true' if value else 'false'}; }}")


def kwin_state(prefix):
    """Ask the compositor itself (clients are not told about minimization on Wayland)."""
    marker = f"SLSTATE{int(time.time() * 1000)}"
    kwin_script(
        f"for (const w of workspace.windowList()) {{ if (w.caption.startsWith({json.dumps(prefix)})) "
        f"print({json.dumps(marker)} + ' minimized=' + w.minimized "
        "+ ' active=' + (workspace.activeWindow === w)); }")
    time.sleep(0.3)
    # KWin script print() goes to the journal of the (nested) kwin process.
    out = subprocess.run(["journalctl", "--user", "--since", "-30 s", "-o", "cat"], capture_output=True, text=True).stdout
    lines = [ln for ln in out.splitlines() if marker in ln]
    return lines[-1].split(marker, 1)[1].strip() if lines else "unknown"


def cover_with_user(prefix):
    """Put the LAB-USER window exactly over the target window and raise it (target fully covered)."""
    return kwin_script(
        f"let t=null,u=null; for (const w of workspace.windowList()) {{ if (w.caption.startsWith({json.dumps(prefix)})) t=w; "
        "if (w.caption.startsWith('LAB-USER')) u=w; } if (t && u) { u.frameGeometry = {x: t.frameGeometry.x - 20, "
        "y: t.frameGeometry.y - 20, width: t.frameGeometry.width + 40, height: t.frameGeometry.height + 40}; "
        "workspace.activeWindow = u; }")


def frames():
    desk = Atspi.get_desktop(0)
    for i in range(desk.get_child_count()):
        app = desk.get_child_at_index(i)
        if app is None:
            continue
        for j in range(app.get_child_count()):
            w = app.get_child_at_index(j)
            if w is not None and w.get_role() in (Atspi.Role.FRAME, Atspi.Role.WINDOW, Atspi.Role.DIALOG):
                yield w


def frame(prefix):
    for w in frames():
        if (w.get_name() or "").startswith(prefix):
            return w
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


def active(w):
    try:
        return w.get_state_set().contains(S.ACTIVE)
    except Exception:  # noqa: BLE001
        return False


def wait_title(prefix, needle, seconds=6):
    t0 = time.time()
    while time.time() - t0 < seconds:
        w = frame(prefix)
        if w is not None and needle in (w.get_name() or ""):
            return round((time.time() - t0) * 1000)
        time.sleep(0.05)
    return None


def press(win, names):
    btn = find(win, lambda a: a.get_role() == Atspi.Role.PUSH_BUTTON and (a.get_name() or "") in names)
    a = btn.get_action_iface()
    n = [Atspi.Action.get_action_name(a, k).lower() for k in range(Atspi.Action.get_n_actions(a))]
    Atspi.Action.do_action(a, n.index("press") if "press" in n else n.index("click") if "click" in n else 0)


def main():
    user = frame("LAB-USER")
    for mode in ("minimized", "covered"):
        for prefix, label, names, expect in (("LAB d=", "chromium", ("real button",), "b={n}"),
                                             ("GTKLAB", "gtk3", ("press me",), "clicks={n}")):
            win = frame(prefix)
            if win is None:
                log(mode=mode, target=label, fatal="window not found")
                continue
            if mode == "minimized":
                set_minimized(prefix, True)
            else:
                set_minimized(prefix, False)
                cover_with_user(prefix)
            time.sleep(1.5)
            win = frame(prefix)
            if win is None:
                log(mode=mode, target=label, fatal="window not found")
                continue
            iconified = kwin_state(prefix)
            showing = win.get_state_set().contains(S.SHOWING)
            title0 = win.get_name() or ""
            count = 0
            for part in title0.split():
                if part.startswith(expect.split("=")[0] + "="):
                    count = int(part.split("=")[1])
            err = None
            try:
                press(win, names)
            except Exception as e:  # noqa: BLE001
                err = str(e)
            ms = wait_title(prefix, expect.format(n=count + 1))
            log(mode=mode, target=label, kwin=iconified, showing=showing, effectAfterMs=ms,
                targetActivated=active(frame(prefix)), userActive=active(user), error=err)
        set_minimized("LAB d=", False)
        set_minimized("GTKLAB", False)


main()
