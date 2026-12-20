# pyright: reportMissingImports=false, reportMissingModuleSource=false
"""Optional Xwayland text transport. Only the user-facing CLI can start an opted-in process.

No global input, clipboard, remapping, window activation or arbitrary key API. The AT-SPI caller
owns the editor identity, focus and exact value checks. python-xlib is optional for normal use.
"""
import os
import re
import stat
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path


class Refused(RuntimeError):
    pass


class ReadPending(Refused):
    """An accessibility subtree may be partway through an asynchronous text update."""


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def current_uid():
    getuid = getattr(os, 'getuid', None)
    if getuid is None:
        raise Refused('Linux is required')
    return getuid()


def runtime_dir():
    path = Path(os.environ.get('XDG_RUNTIME_DIR', f'/run/user/{current_uid()}'))
    st = path.lstat()
    require(path.is_absolute() and stat.S_ISDIR(st.st_mode) and st.st_uid == current_uid() and not st.st_mode & 0o077,
            'a private XDG_RUNTIME_DIR is required')
    return path


def registration(pid):
    # The application can wipe its original environment (Electron does). Bind the opt-in to the
    # direct child, its birth time and its still-live supervisor instead of a name or executable.
    fields = Path(f'/proc/{pid}/stat').read_bytes().rsplit(b') ', 1)[1].split()
    parent, start = int(fields[1]), int(fields[19])
    return runtime_dir() / f'sidelane-xw-{parent}-{pid}-{start}'


def registered(pid):
    try:
        path = registration(pid)
        st = path.lstat()
        return (stat.S_ISREG(st.st_mode) and st.st_uid == current_uid() and not st.st_mode & 0o077
                and st.st_size < 64 and path.read_text() == os.environ.get('DISPLAY'))
    except (OSError, ValueError, IndexError, Refused):
        return False


def check_ime(pid):
    # A wrapper may have overridden GTK_IM_MODULE. Never try the shared IME as a fallback.
    env = Path(f'/proc/{pid}/environ').read_bytes().split(b'\0')
    require(all(v == b'GTK_IM_MODULE=gtk-im-context-simple' for v in env if v.startswith(b'GTK_IM_MODULE=')),
            'the launcher input context was overridden')
    maps = Path(f'/proc/{pid}/maps').read_bytes().lower()
    require(b'libgtk-3.so' in maps and b'fcitx' not in maps and b'libibus' not in maps and b'im-ibus' not in maps,
            'cannot confirm an isolated GTK 3 input context')


def connect():
    require(re.fullmatch(r':\d+(?:\.\d+)?', os.environ.get('DISPLAY', '')), 'a local DISPLAY is required')
    try:
        from Xlib import display
    except ImportError as exc:
        raise Refused('install python-xlib for optional Xwayland typing') from exc
    d = display.Display()
    extension = d.query_extension('XWAYLAND')
    if not extension or not extension.present or not d.has_extension('X-Resource'):
        d.close()
        raise Refused('Xwayland with X-Resource local PID support is required')
    return d


def launch(args):
    require(args and not args[0].startswith('-'), 'usage: sidelane xwayland <app> [args...]')
    runtime_dir()
    with closing(connect()):
        pass
    print('Sidelane: experimental typing for this launch only. Normal IME input in this app may be unavailable. '
          'Quit and launch normally to restore it. Desktop consent still applies.', file=sys.stderr)
    env = dict(os.environ, GTK_IM_MODULE='gtk-im-context-simple')
    with subprocess.Popen(args, env=env) as child:
        path = registration(child.pid)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, 'w') as f:
                f.write(env['DISPLAY'])
            return child.wait()
        finally:
            path.unlink(missing_ok=True)


def keystrokes(text):
    """Preflight the entire request. No Enter, Tab, controls, editing or submission shortcuts."""
    require(0 < len(text) <= 64 and text.isprintable() and '\ufffc' not in text,
            'Xwayland accepts 1–64 printable characters on one line')
    require(text == text.strip() and '  ' not in text, 'leading, trailing or repeated spaces are unsupported')
    # Each pair is a key name and X modifier mask. Only GTK simple's Unicode entry uses Ctrl.
    for char in text:
        if char.isascii() and char.isalnum():
            yield [(char.lower(), int(char.isupper()))]
        elif char == ' ':
            yield [('space', 0)]
        else:
            yield [(part, 5) for part in ['u', *format(ord(char), 'x'), 'space']]  # ShiftMask | ControlMask


def target_window(d, pid, size):
    from Xlib import X
    from Xlib.ext import res
    root = d.screen().root
    clients = root.get_full_property(d.intern_atom('_NET_CLIENT_LIST'), X.AnyPropertyType)
    if clients is None or not len(clients.value):
        raise Refused('cannot enumerate Xwayland clients')
    candidates = []
    for xid in clients.value:
        w = d.create_resource_object('window', int(xid))
        owner = w.get_full_property(d.intern_atom('_NET_WM_PID'), X.AnyPropertyType)
        if owner is not None and list(owner.value) == [pid] and w.get_attributes().map_state == X.IsViewable:
            candidates.append(w)
    require(len(candidates) == 1, 'need exactly one visible Xwayland window of this process')
    w = candidates[0]
    # _NET_WM_PID is only a hint. Require the X server to independently attest the client PID.
    ids = d.res_query_client_ids([{'client': w.id, 'mask': res.LocalClientPIDMask}]).ids
    require(len(ids) == 1 and list(ids[0].value) == [pid], 'X server could not verify the window owner')
    g = w.get_geometry()
    require((g.width, g.height) == size, 'Xwayland and accessibility window sizes disagree')
    return w


class Watch:
    """Observe real focus changes, including a transient activation between two samples."""
    def __init__(self, d, w):
        from Xlib import X
        self.d, self.w, self.root = d, w, d.screen().root
        self.active = d.intern_atom('_NET_ACTIVE_WINDOW')
        self.clients = d.intern_atom('_NET_CLIENT_LIST')
        self.root.change_attributes(event_mask=X.PropertyChangeMask)
        w.change_attributes(event_mask=X.FocusChangeMask | X.StructureNotifyMask)
        self.before = self.focus()
        self.deadline = time.monotonic() + 11
        self.check()

    def focus(self):
        active = self.root.get_full_property(self.active, 0)
        focus = self.d.get_input_focus().focus
        if active is None or len(active.value) != 1 or not hasattr(focus, 'id'):
            raise Refused('unknown X focus')
        return int(active.value[0]), focus.id

    def check(self):
        from Xlib import X
        require(time.monotonic() < self.deadline, 'typing deadline reached')
        require(self.w.id not in self.before and self.focus() == self.before, 'foreground changed')
        require(not self.root.query_pointer().mask & (X.ShiftMask | X.ControlMask | X.Mod1Mask | X.Mod4Mask | 0x1f00),
                'user is holding a modifier or pointer button')
        while self.d.pending_events():
            event = self.d.next_event()
            if event.type == X.PropertyNotify and event.atom not in (self.active, self.clients):
                continue
            require(event.type not in (X.PropertyNotify, X.FocusIn, X.FocusOut, X.UnmapNotify, X.DestroyNotify,
                                       X.ConfigureNotify, X.MappingNotify), 'window, focus or keyboard map changed')


def prefix_matches(actual, prefix):
    # Blink temporarily renders a trailing space as NBSP until the following character is typed.
    # Only accept this at the cursor, never for a draft or the completed string.
    return actual == prefix or (prefix.endswith(' ') and actual == prefix[:-1] + '\xa0')


def wait_for_echo(read_editor, watch, prefix):
    until = time.monotonic() + 0.45
    while time.monotonic() < until:
        watch.check()
        try:
            if prefix_matches(read_editor(), prefix):
                return
        except ReadPending:
            pass  # Retry the read only, never a keystroke.
        time.sleep(0.025)
    raise Refused(f'editor readback mismatch at character {len(prefix)}')


def type_empty(pid, size, text, read_editor):
    """Called only after normal accessibility and policy checks. Never retry a partial write."""
    plan = list(keystrokes(text))
    check_ime(pid)
    with closing(connect()) as d:
        from Xlib import XK, X, protocol

        w = target_window(d, pid, size)
        watch = Watch(d, w)
        codes = {name: d.keysym_to_keycode(XK.string_to_keysym(name)) for seq in plan for name, _ in seq}
        require(all(code and d.keycode_to_keysym(code, 0) == XK.string_to_keysym(name)
                    for name, code in codes.items()), 'unsupported keyboard layout')
        require(registered(pid) and read_editor() == '', 'expected an empty opted-in editor')
        watch.check()

        def notify(kind):
            w.send_event(kind(window=w, mode=X.NotifyNormal, detail=X.NotifyNonlinear), propagate=False)
            d.sync()

        try:
            try:
                notify(protocol.event.FocusIn)  # local notification, not XSetInputFocus
                time.sleep(0.06)
                check_ime(pid)
                for i, seq in enumerate(plan):
                    require(registered(pid) and prefix_matches(read_editor(), text[:i]), 'editor changed')
                    for name, mask in seq:
                        watch.check()
                        for kind in (protocol.event.KeyPress, protocol.event.KeyRelease):
                            w.send_event(kind(time=X.CurrentTime, root=watch.root, window=w, child=X.NONE,
                                              root_x=1, root_y=1, event_x=1, event_y=1, state=mask,
                                              detail=codes[name], same_screen=1), propagate=False)
                        d.sync()
                        time.sleep(0.012)
                    wait_for_echo(read_editor, watch, text[:i+1])
            finally:
                # Never blur a window the user has actually taken over.
                if w.id not in watch.focus():
                    notify(protocol.event.FocusOut)
            time.sleep(0.1)
            watch.check()
            require(read_editor() == text, 'final readback mismatch')
        except Exception as exc:
            raise RuntimeError('XWAYLAND_STOP: input may be partial. Inspect the draft before retrying or submitting. '
                               + str(exc)) from exc


if __name__ == '__main__':
    try:
        sys.exit(launch(sys.argv[1:]))
    except Exception as error:
        sys.exit(f'sidelane xwayland: {error}')
