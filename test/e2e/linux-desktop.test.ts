/**
 * Linux desktop layer, end to end: real AT-SPI helper + DesktopSession against real GTK, Qt and Chromium
 * windows. Only runs inside the isolated lab (private D-Bus session + nested kwin_wayland):
 *
 *   native/linux/lab/lab_env.sh npx vitest run --config vitest.e2e.config.ts test/e2e/linux-desktop.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DesktopSession } from '../../src/native/desktop.js';
import { LinuxHost } from '../../src/native/linux.js';
import { mergePolicy } from '../../src/policy/policy.js';

const inLab = process.platform === 'linux' && process.env.SIDELANE_LAB === '1';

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
    desktop = new DesktopSession(async () => host, mergePolicy({}));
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
    expect(await desktop.bind(wins[0].title)).toMatch(/cannot measure overlap/);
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

  it('refuses to tap text fields (that would only focus them)', async () => {
    const snap = await desktop.snapshot();
    await expect(desktop.click(ref(snap, /textbox[^\n]*\[ref=(w\d+)\]/))).rejects.toThrow(/use desktop_type/);
  });
});
