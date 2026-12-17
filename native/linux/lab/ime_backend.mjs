// Run only via ime_lab.sh backend, inside its disposable KWin / D-Bus session.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { DesktopSession } from '../../../dist/native/desktop.js';
import { LinuxHost } from '../../../dist/native/linux.js';
import { mergePolicy } from '../../../dist/policy/policy.js';

assert.ok(['backend', 'takeover'].includes(process.env.IME_CASE));
assert.equal(process.env.WAYLAND_DISPLAY, 'sidelane-ime');
assert.match(process.cwd(), /^\/tmp\/sidelane-ime\.\w+$/);
assert.equal(process.env.XDG_RUNTIME_DIR, `${process.cwd()}/run`);
assert.ok(statSync('run/sidelane-ime').isSocket());
const host = await LinuxHost.start();
const desktop = new DesktopSession(async () => host, mergePolicy({}), {
  consent: { mode: 'allow', timeoutMs: 1000, store: null },
});
try {
  const windows = await host.windows('IME-LAB');
  const user = windows.find(w => w.title.includes('"name":"user"'));
  const target = windows.find(w => w.title.includes('"name":"target"'));
  assert.ok(user && target && user.pid !== target.pid);
  assert.equal((await host.focusState()).activeWindowId, user.id);
  await desktop.bind(target.title);
  const editor = async () => {
    const snap = await desktop.snapshot();
    const ref = /textbox "Lab editor"[^\n]*\[ref=(w\d+)\]/.exec(snap)?.[1];
    assert.ok(ref, snap);
    return ref;
  };
  const field = (await host.snapshot(target.id)).nodes.find(n => n.name === 'Lab editor' && n.role === 'textbox');
  assert.ok(field?.objectId);
  await assert.rejects(host.setValue(target.id, field.ref, 'stale', {
    role: 'textbox', name: field.name, objectId: field.objectId + '-replaced',
  }), /STALE/);
  const other = /textbox "Other editor"[^\n]*\[ref=(w\d+)\]/.exec(await desktop.snapshot())?.[1];
  assert.ok(other);
  await assert.rejects(desktop.type(other, 'wrong destination'), /internally focused/);
  const ref = await editor();
  await assert.rejects(desktop.type(ref, 'no\nsubmit'), /printable/);
  await assert.rejects(desktop.type(ref, 'a'.repeat(65)), /printable/);
  if (process.env.IME_CASE === 'takeover') {
    await assert.rejects(desktop.type(ref, 'a'.repeat(64)), /Stopped: XWAYLAND_STOP/);
    assert.match(await desktop.status(), /no window bound/);
  } else {
    const result = await desktop.type(ref, 'Sidelane 测试!');
    assert.match(result, /via Xwayland/);
    assert.match(result, /reads back the new value/);
    await assert.rejects(desktop.type(ref, 'again'), /Unknown ref/);
    await assert.rejects(desktop.type(await editor(), 'overwrite'), /empty/);
    assert.equal((await host.focusState()).activeWindowId, user.id);
    console.log(result);
  }
} catch (error) {
  // Only the two synthetic lab pages. The title mirrors the renderer's actual text, not AT-SPI.
  console.error('Lab renderer state:', (await host.windows('IME-LAB')).map(w => w.title));
  throw error;
} finally {
  await desktop.close();
  host.close();
}
