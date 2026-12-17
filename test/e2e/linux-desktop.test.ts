/**
 * Linux desktop layer, end to end: real AT-SPI helper + DesktopSession against real GTK, Qt and Chromium
 * windows. Only runs inside the isolated lab (private D-Bus session + nested kwin_wayland):
 *
 *   native/linux/lab/lab_env.sh npx vitest run --config vitest.e2e.config.ts test/e2e/linux-desktop.test.ts
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DesktopSession } from '../../src/native/desktop.js';
import { LinuxHost } from '../../src/native/linux.js';
import { mergePolicy } from '../../src/policy/policy.js';

const inLab = process.platform === 'linux' && process.env.SIDELANE_LAB === '1';

/** Minimize / restore lab windows through the NESTED KWin (private session bus of the lab only). */
function kwinMinimize(captionPrefix: string, minimized: boolean): void {
  const dir = mkdtempSync(join(tmpdir(), 'sl-kwin-'));
  const file = join(dir, 'm.js');
  writeFileSync(file, `for (const w of workspace.windowList()) if (w.caption.startsWith(${JSON.stringify(captionPrefix)})) w.minimized = ${minimized};`);
  const name = `sl${Date.now()}`;
  const gd = (...a: string[]) => execFileSync('gdbus', ['call', '--session', '--dest', 'org.kde.KWin', ...a]).toString();
  const id = /\((\d+),?\)/.exec(gd('--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.loadScript', file, name))![1];
  gd('--object-path', `/Scripting/Script${id}`, '--method', 'org.kde.kwin.Script.run');
  execFileSync('sleep', ['0.5']);
  gd('--object-path', '/Scripting', '--method', 'org.kde.kwin.Scripting.unloadScript', name);
}

describe.skipIf(!inLab)('Linux desktop layer in the lab (AT-SPI, KWin Wayland)', () => {
  let host: LinuxHost;
  let desktop: DesktopSession;
  const userActive = async () => {
    const wins = await host.windows('LAB-USER');
    const f = await host.focusState();
    return f.activeWindowId === wins[0]?.id;
  };
  const ref = (snap: string, re: RegExp) => {
    const m = re.exec(snap);
    if (!m) throw new Error(`no match for ${re} in:\n${snap}`);
    return m[1];
  };

  beforeAll(async () => {
    host = await LinuxHost.start();
    // Real consent path: the lab's notification service answers the prompt (see fake_notifyd.py).
    desktop = new DesktopSession(async () => host, mergePolicy({}), { consent: { mode: 'ask', timeoutMs: 20_000, store: null } });
  });
  afterAll(() => host?.close());

  it('lists the lab windows and the user window holds focus', async () => {
    const list = await desktop.listWindows();
    expect(list).toMatch(/GTKLAB/);
    expect(list).toMatch(/QTLAB/);
    expect(list).toMatch(/"LAB d=/);
    expect(await userActive()).toBe(true);
  });

  it('GTK: types and presses in the background; focus stays with the user', async () => {
    const wins = await host.windows('GTKLAB');
    expect(await desktop.bind(wins[0].title)).toMatch(/Bound A = "GTKLAB/);
    let snap = await desktop.snapshot();
    expect(snap).toMatch(/button "press me" \[ref=w\d+\]/);
    const typed = await desktop.type(ref(snap, /textbox[^\n]*\[ref=(w\d+)\]/), '张三 Alice');
    expect(typed).toMatch(/Focus untouched \(verified\)/);
    expect(typed).toMatch(/reads back the new value/);
    expect(await desktop.click(ref(snap, /button "press me" \[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    await new Promise((r) => setTimeout(r, 400));
    snap = await desktop.snapshot();
    expect(snap).toMatch(/clicks=1 value=张三 Alice active=0/);
    expect(await userActive()).toBe(true);
    // The bind asked the user through a desktop notification (answered by the lab's notification service).
    const asked = join(process.env.SIDELANE_LAB_WORK ?? '/tmp', 'notifications.log');
    expect(existsSync(asked) ? readFileSync(asked, 'utf8') : '').toMatch(/Sidelane.*\n?.*GTKLAB/s);
  });

  it('Qt: types into a dialog in the background', async () => {
    await desktop.bind('QTLAB');
    const snap = await desktop.snapshot();
    const typed = await desktop.type(ref(snap, /textbox[^\n]*\[ref=(w\d+)\]/), 'Qt 输入');
    expect(typed).toMatch(/Focus untouched/);
    expect(typed).toMatch(/reads back/);
    expect(await userActive()).toBe(true);
  });

  it('Chromium: taps elements (incl. onclick divs) in the background; typing is refused with guidance', async () => {
    const wins = await host.windows('LAB d=');
    await desktop.bind(wins[0].title);
    let snap = await desktop.snapshot();
    expect(await desktop.click(ref(snap, /button "real button" \[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    expect(await desktop.click(ref(snap, /text "div with onclick" \[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    await new Promise((r) => setTimeout(r, 400));
    snap = await desktop.snapshot(); // the title (page state) changed: reported, binding kept
    expect(snap).toMatch(/title changed/);
    expect(snap).toMatch(/LAB d=1 b=1 .*hf=0/);
    await expect(desktop.type(ref(snap, /textbox[^\n]*\[ref=(w\d+)\]/), 'x')).rejects.toThrow(/does not allow setting text through accessibility/);
    expect(await userActive()).toBe(true);
  });

  it('Chromium: scrolls and turns a picker in the background (AT-SPI scroll_to / scroll_to_point), focus untouched', async () => {
    const wins = await host.windows('LAB d=');
    await desktop.bind(wins[0].title);
    let snap = await desktop.snapshot();
    expect(await desktop.pick(ref(snap, /text "2007"[^\n]*\[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    await new Promise((r) => setTimeout(r, 400));
    snap = await desktop.snapshot();
    expect(snap).toMatch(/pv=2007/);
    expect(await desktop.scroll({ ref: ref(snap, /text "deep marker"[^\n]*\[ref=(w\d+)\]/), align: 'top' })).toMatch(/Focus untouched/);
    await new Promise((r) => setTimeout(r, 400));
    snap = await desktop.snapshot();
    const sy = Number(/sy=(\d+)/.exec(snap)![1]);
    expect(sy).toBeGreaterThan(1500);
    await desktop.scroll({ direction: 'up', pages: 1 });
    await new Promise((r) => setTimeout(r, 400));
    snap = await desktop.snapshot();
    expect(Number(/sy=(\d+)/.exec(snap)![1])).toBeLessThan(sy);
    await desktop.scroll({ ref: ref(snap, /button "real button"[^\n]*\[ref=(w\d+)\]/), align: 'top' }); // leave the page as found
    expect(await userActive()).toBe(true);
  });

  it('works while the window is minimized (GTK + Chromium), focus untouched', async () => {
    const gtk = (await host.windows('GTKLAB'))[0];
    const chromium = (await host.windows('LAB d='))[0];
    await desktop.bind(gtk.title);
    await desktop.bind(chromium.title, undefined, { add: true });
    kwinMinimize('GTKLAB', true);
    kwinMinimize('LAB d=', true);
    await new Promise((r) => setTimeout(r, 800));
    const g = await desktop.snapshot({ window: 'A' });
    expect(await desktop.type(ref(g, /textbox[^\n]*\[ref=(w\d+)\]/), 'minimized ok')).toMatch(/Focus untouched/);
    expect(await desktop.click(ref(g, /button "press me" \[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    const c = await desktop.snapshot({ window: 'B' });
    expect(await desktop.click(ref(c, /button "real button"[^\n]*\[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    await new Promise((r) => setTimeout(r, 400));
    expect((await host.windows('GTKLAB'))[0].title).toMatch(/clicks=2 value=minimized ok/);
    expect((await host.windows('LAB d='))[0].title).toMatch(/ b=2 /);
    expect(await userActive()).toBe(true);
    kwinMinimize('GTKLAB', false);
    kwinMinimize('LAB d=', false);
  });

  it('refuses to tap text fields (that would only focus them)', async () => {
    const snap = await desktop.snapshot();
    await expect(desktop.click(ref(snap, /textbox[^\n]*\[ref=(w\d+)\]/))).rejects.toThrow(/use desktop_type/);
  });
});
