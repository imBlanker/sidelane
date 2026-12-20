# pyright: reportMissingImports=false, reportMissingModuleSource=false
# python-xlib is installed on the Linux lab host only.
"""Only run from ime_lab.sh. Exercise two disposable Xwayland Chromium windows, never a live app."""
import json
import os
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path

from Xlib import XK, X, display, error, protocol


def wait_for(description, probe):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.05)
    raise RuntimeError(f"timed out: {description}")


def state(d, window):
    prop = window.get_full_property(d.intern_atom('_NET_WM_NAME'), X.AnyPropertyType)
    if prop and prop.value.startswith(b'IME-LAB '):
        return json.JSONDecoder().raw_decode(prop.value.decode()[8:])[0]
    return {}


def launch(stack, d, name, module, log):
    page = Path(__file__).with_name('ime_lab.html').as_uri()
    backend = os.environ['IME_CASE'] in ('backend', 'takeover')
    wrapped = backend and name == 'target'
    launcher = ['node', str(Path(__file__).resolve().parents[3] / 'dist/cli.js'), 'xwayland'] if wrapped else []
    proc = stack.enter_context(subprocess.Popen([
        *launcher, 'chromium', '--ozone-platform=x11', '--disable-gpu', '--disable-background-networking',
        *(['--force-renderer-accessibility'] if backend else []),
        '--no-first-run', '--no-default-browser-check', '--password-store=basic',
        '--user-data-dir=' + str(Path.cwd() / name), f'--app={page}?{name}',
    ], env=dict(os.environ, GTK_IM_MODULE=module), stdout=log, stderr=log))
    stack.callback(proc.terminate)

    def find():
        if proc.poll() is not None:
            raise RuntimeError(f'{name}: Chromium exited during startup')
        for w in d.screen().root.query_tree().children:
            try:
                pid = w.get_full_property(d.intern_atom('_NET_WM_PID'), X.AnyPropertyType)
                if not pid or (not wrapped and pid.value[0] != proc.pid):
                    continue
                if state(d, w).get('name') == name and d.get_input_focus().focus == w:
                    return w
            except error.BadWindow:
                continue  # A transient Chromium startup window vanished after query_tree().
        return None

    return wait_for(f'focused {name} window', find)


def key(d, window, char, modifiers=0):
    code = d.keysym_to_keycode(XK.string_to_keysym(char))
    if not code:
        raise ValueError(f'unmapped lab key: {char}')
    for kind in (protocol.event.KeyPress, protocol.event.KeyRelease):
        window.send_event(kind(time=X.CurrentTime, root=d.screen().root, window=window, child=X.NONE,
                               root_x=1, root_y=1, event_x=1, event_y=1, state=modifiers, detail=code,
                               same_screen=1), propagate=False)
    d.sync()
    time.sleep(0.045)


def type_in_target(d, target, isolated):
    # Local events only. Do not call XSetInputFocus or feed the system keyboard queue.
    def notify(kind):
        target.send_event(kind(window=target, mode=X.NotifyNormal, detail=X.NotifyNonlinear), propagate=False)
        d.sync()

    notify(protocol.event.FocusIn)
    try:
        for char in 'sidelane':
            key(d, target, char)
        if isolated:
            # GTK's simple input context accepts Ctrl+Shift+U, hex digits, space.
            for char in '测试':
                for part in ['u', *format(ord(char), 'x'), 'space']:
                    key(d, target, part, X.ControlMask | X.ShiftMask)
    finally:
        notify(protocol.event.FocusOut)


def begin_composition(d, user):
    subprocess.run(['fcitx5-remote', '-s', 'rime'], check=True)
    wait_for('Rime', lambda: subprocess.check_output(['fcitx5-remote', '-n']).strip() == b'rime')
    # A fresh Rime profile can take seconds to deploy its dictionaries. Retry only when we
    # positively see a literal 'n' in our disposable page, never during an active composition.
    for _ in range(25):
        key(d, user, 'n')
        time.sleep(0.3)
        sample = state(d, user)
        if sample.get('starts') == 1:
            key(d, user, 'i')
            wait_for('Pinyin preedit ni', lambda: state(d, user).get('text') == 'ni')
            return state(d, user)
        if sample.get('text') != 'n' or sample.get('starts') != 0:
            raise RuntimeError(f'unexpected IME state: {sample}')
        key(d, user, 'BackSpace')
        wait_for('empty editor', lambda: state(d, user).get('text') == '')
    raise RuntimeError('Rime did not start a composition')


def verify(case, before, during, after, result, lost):
    expected = {'baseline': '', 'shared': 'sidelane', 'isolated': 'sidelane测试', 'backend': 'Sidelane 测试!'}[case]
    if lost or not after['focus'] or result['focus'] or result['text'] != expected:
        raise RuntimeError('focus changed or target text mismatch')
    if before['ends'] or during != before or after['ends'] != 1 or after['starts'] != 1 or after['text'] != '你好':
        raise RuntimeError('foreground Pinyin interrupted or unexpected Rime conversion')


def takeover(stack, d, target, user):
    # Inside this virtual desktop only, open a third window while the first is still being filled.
    runner = stack.enter_context(subprocess.Popen(['node', str(Path(__file__).with_name('ime_backend.mjs'))]))
    stack.callback(runner.terminate)
    wait_for('first character', lambda: state(d, target).get('text'))
    other = stack.enter_context(subprocess.Popen(['xmessage', 'User changed windows in the lab']))
    stack.callback(other.terminate)
    wait_for('different foreground', lambda: d.get_input_focus().focus not in (target, user))
    if runner.wait(timeout=15) != 0:
        raise RuntimeError('the backend did not stop cleanly')
    time.sleep(0.3)
    draft = state(d, target)['text']
    if not 0 < len(draft) < 64 or draft != 'a' * len(draft) or state(d, target)['focus']:
        raise RuntimeError('wrong draft or local focus not released after interruption')
    print(f'Takeover stopped background typing after {len(draft)}/64 characters')


def main():
    case = os.environ['IME_CASE']
    work = Path.cwd()
    if not (work == Path.home() and work.parent.parts == ('/', 'tmp') and work.name.startswith('sidelane-ime.')
            and os.environ['WAYLAND_DISPLAY'] == 'sidelane-ime' and (work / 'run/sidelane-ime').is_socket()):
        raise RuntimeError('run ime_lab.sh in its private desktop')
    isolated = case == 'isolated'
    with ExitStack() as stack:
        d = display.Display()
        stack.callback(d.close)
        windows = []
        for name, module in (('target', 'gtk-im-context-simple' if isolated else 'fcitx'), ('user', 'fcitx')):
            try:
                log = stack.enter_context(open(f'{name}.log', 'w'))
            except OSError as exc:
                raise RuntimeError(f'cannot open the {name} browser log in the lab directory') from exc
            windows.append(launch(stack, d, name, module, log))
        target, user = windows
        wait_for('foreground editor', lambda: state(d, user).get('focus'))
        if case == 'takeover':
            takeover(stack, d, target, user)
            return
        user.change_attributes(event_mask=X.FocusChangeMask)
        d.sync()
        before = begin_composition(d, user)
        if case == 'backend':
            def desktop_state():
                pos = d.screen().root.query_pointer()
                return pos.root_x, pos.root_y, d.get_selection_owner(d.intern_atom('CLIPBOARD'))

            original = desktop_state()
            subprocess.run(['node', str(Path(__file__).with_name('ime_backend.mjs'))], check=True, timeout=30)
            if desktop_state() != original:
                raise RuntimeError('pointer or clipboard ownership changed')
        elif case != 'baseline':
            type_in_target(d, target, isolated)
        time.sleep(0.3)
        during = state(d, user)
        for char in ['h', 'a', 'o', 'space']:
            key(d, user, char)
        time.sleep(0.4)
        after = state(d, user)
        result = state(d, target)
        lost = d.get_input_focus().focus != user or after['blurs'] != before['blurs']
        while d.pending_events():
            lost |= d.next_event().type == X.FocusOut
        print(json.dumps({'case': case, 'before': before, 'during': during, 'after': after,
                          'target': result, 'lostFocus': lost}, ensure_ascii=False))
        verify(case, before, during, after, result, lost)


if __name__ == '__main__':
    main()
