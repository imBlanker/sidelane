#!/usr/bin/env python3
# pyright: reportMissingImports=false
"""Lab probe: which stable identifiers does AT-SPI expose for top-level windows?"""
import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi  # noqa: E402

desk = Atspi.get_desktop(0)
for i in range(desk.get_child_count()):
    app = desk.get_child_at_index(i)
    if app is None:
        continue
    for j in range(app.get_child_count()):
        w = app.get_child_at_index(j)
        if w is None:
            continue
        info = {"app": app.get_name(), "pid": app.get_process_id(), "win": w.get_name(), "role": w.get_role_name()}
        for attr in ("path", "get_id", "get_accessible_id", "get_unique_id"):
            try:
                v = getattr(w, attr, None)
                info[attr] = v() if callable(v) else v
            except Exception as e:  # noqa: BLE001
                info[attr] = f"ERR {e}"
        print(info, flush=True)
