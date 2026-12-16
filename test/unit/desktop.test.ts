import { describe, expect, it } from 'vitest';
import { renderNative } from '../../src/native/render.js';
import { DesktopSession } from '../../src/native/desktop.js';
import type { Coverage, Expect, FocusState, Guard, NativeHost, NativeNodeWithStates, NodeRole, NodeStates, WindowInfo } from '../../src/native/protocol.js';
import { mergePolicy } from '../../src/policy/policy.js';
import { reservedReason } from '../../src/policy/sensitive.js';

const node = (ref: string, role: NodeRole, name = '', extra: { value?: string; states?: NodeStates } = {}): NativeNodeWithStates => ({
  ref,
  depth: ref ? ref.split('.').length : 0,
  role,
  name,
  value: extra.value ?? '',
  states: extra.states ?? {},
});

// A miniature of the real 粤就业 "编辑简历" page, as a host reports it (normalized roles).
const PAGE: NativeNodeWithStates[] = [
  node('', 'other', '粤就业'),
  node('0', 'button', '关闭', { states: { chrome: true } }), // window chrome: must never be exposed
  node('1', 'document', '编辑简历'),
  node('1.0', 'other'),
  node('1.0.0', 'text', '期望职位'),
  node('1.0.1', 'text', '请选择'),
  node('1.0.2', 'textbox', '', { states: { disabled: true } }),
  node('1.0.3', 'text', '选择'),
  node('1.1.0', 'text', '*'),
  node('1.1.1', 'text', '职位名称'),
  node('1.1.2', 'text', '请输入'),
  node('1.1.3', 'textbox', ''),
  node('1.2.0', 'text', '期望薪酬（元/月）'),
  node('1.2.1', 'textbox', '', { value: '15000' }),
  node('1.3', 'text', '保存'),
  node('1.4', 'text', '投递简历'),
  node('1.5', 'textbox', '', { states: { protected: true } }),
  node('1.6', 'button', '关闭'), // a page button that happens to be named like a window control
  node('1.7', 'text', 'hidden', { states: { invisible: true } }),
];

describe('renderNative', () => {
  const r = renderNative(PAGE);
  it('renders page content with short refs and labels fields by the text before them', () => {
    expect(r.text).toContain('- page "编辑简历"');
    expect(r.text).toMatch(/- textbox "期望职位" placeholder="请选择" \[readonly: tap the nearby 选择\/picker instead\] \[ref=w\d+\]/);
    expect(r.text).toMatch(/- textbox "职位名称" placeholder="请输入" \[ref=w\d+\]/);
    expect(r.text).toMatch(/- textbox "期望薪酬（元\/月）" value="15000" \[ref=w\d+\]/);
    expect(r.text).toMatch(/- text "保存" \[ref=w\d+\]/);
    expect(r.text).toMatch(/\[password\]/);
    expect(r.text).not.toContain('hidden');
  });
  it('never exposes window chrome', () => {
    expect([...r.refs.values()].some((t) => t.path === '0')).toBe(false);
  });
  it('maps refs back to host paths', () => {
    const job = [...r.refs.values()].find((t) => t.label === '职位名称' && t.editable)!;
    expect(job.path).toBe('1.1.3');
  });
  it('filters by query', () => {
    const t = renderNative(PAGE, { query: '薪酬' }).text;
    expect(t.split('\n')).toHaveLength(2);
    expect(t).toMatch(/^- textbox "期望薪酬[^\n]*value="15000"/m);
  });
  it('renders plain native apps (no documents) from the root, minus window controls', () => {
    const app = renderNative([
      node('', 'other', 'Settings'),
      node('0', 'button', 'Close'),
      node('1', 'text', 'Name'),
      node('2', 'textbox', '', { value: 'x' }),
      node('3', 'button', 'Apply'),
    ]).text;
    expect(app).toMatch(/textbox "Name" value="x"/);
    expect(app).toMatch(/button "Apply"/);
    expect(app).not.toMatch(/Close/);
  });
});

describe('reserved final submission', () => {
  const p = mergePolicy({}).reserved;
  it('reserves whole-form submissions', () => {
    for (const n of ['投递简历', '立即投递', '提交申请', '确认报名', '立即申请', '最终提交', 'Submit application', 'Apply now']) {
      expect(reservedReason(p, [n]), n).not.toBeNull();
    }
  });
  it('does not reserve per-section save / confirm / submit', () => {
    for (const n of ['保存', '确定', '提交', '完成', '下一步', '保存并继续', 'Save', 'OK', 'Submit']) {
      expect(reservedReason(p, [n]), n).toBeNull();
    }
  });
});

class FakeHost implements NativeHost {
  readonly platform = 'fake';
  calls: Array<{ cmd: string; args: unknown[] }> = [];
  active: string | null = 'other';
  covered: number | null = 0;
  activate = false;
  private log(cmd: string, ...args: unknown[]) {
    this.calls.push({ cmd, args });
  }
  private guard(): { guard: Guard } {
    return { guard: { targetActivated: this.activate, userInputDuring: false, restored: true } };
  }
  async windows(query?: string): Promise<WindowInfo[]> {
    this.log('windows', query);
    const win = { id: '42', title: '粤就业', app: 'WeChatAppEx.exe', pid: 7, minimized: false };
    return [win, { ...win, id: '43', title: '粤聚英才' }].filter((w) => !query || w.title.includes(query));
  }
  async focusState(): Promise<FocusState> {
    return { activeWindowId: this.active };
  }
  async coverage(): Promise<Coverage> {
    return { minimized: false, coveredPercent: this.covered, coveredBy: this.covered ? ['Editor'] : [] };
  }
  async snapshot() {
    return { title: '粤就业', nodes: PAGE };
  }
  async click(windowId: string, ref: string, expect: Expect) {
    this.log('click', windowId, ref, expect);
    return this.guard();
  }
  async setValue(windowId: string, ref: string, value: string, expect: Expect) {
    this.log('setValue', windowId, ref, value, expect);
    return this.guard();
  }
  async readValue() {
    return 'AI智能体开发工程师';
  }
  async screenshot() {
    return { png: 'iVBOR' };
  }
  close() {}
}

function setup(opts: { covered?: number | null } = {}) {
  const host = new FakeHost();
  if (opts.covered !== undefined) host.covered = opts.covered;
  let t = 0;
  const d = new DesktopSession(async () => host, mergePolicy({}), { sleep: async (ms) => void (t += ms), now: () => t, conflictWaitMs: 3000 });
  return { host, d };
}
const refOf = (snap: string, re: RegExp) => re.exec(snap)![1];

describe('DesktopSession', () => {
  it('binds exactly one window and refuses ambiguity', async () => {
    const { d } = setup();
    await expect(d.bind('粤')).rejects.toThrow(/Ambiguous/);
    expect(await d.bind('粤就业', 'WeChatAppEx.exe')).toMatch(/Bound to "粤就业".*Only this window/s);
  });

  it('types and taps in the background and reports verified focus', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const r = await d.type(refOf(snap, /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/), 'AI智能体开发工程师');
    expect(r).toMatch(/Focus untouched \(verified\)/);
    expect(r).toMatch(/reads back the new value/);
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Tapped 保存/);
    expect(host.calls.find((c) => c.cmd === 'setValue')!.args).toEqual(['42', '1.1.3', 'AI智能体开发工程师', { role: 'textbox' }]);
  });

  it('refuses the final submission, read-only pickers, password fields and window controls', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    await expect(d.click(refOf(snap, /text "投递简历" \[ref=(w\d+)\]/))).rejects.toThrow(/reserved for the user personally/);
    await expect(d.type(refOf(snap, /textbox "期望职位"[^\n]*\[ref=(w\d+)\]/), 'x')).rejects.toThrow(/read-only/);
    await expect(d.type(refOf(snap, /\[password\] \[ref=(w\d+)\]/), 'x')).rejects.toThrow(/password/);
    await expect(d.click(refOf(snap, /button "关闭" \[ref=(w\d+)\]/))).rejects.toThrow(/window controls/);
    expect(host.calls.some((c) => c.cmd === 'click' || c.cmd === 'setValue')).toBe(false);
  });

  it('refuses to act while the window is measurably covered', async () => {
    const { host, d } = setup({ covered: 40 });
    await d.bind('粤就业');
    const snap = await d.snapshot();
    expect(snap).toMatch(/40% covered/);
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Not done: .*40% covered.*does NOT need focus/);
    expect(host.calls.some((c) => c.cmd === 'click')).toBe(false);
  });

  it('works where overlap cannot be measured (Wayland) and says so', async () => {
    const { d } = setup({ covered: null });
    expect(await d.bind('粤就业')).toMatch(/cannot measure overlap/);
    const snap = await d.snapshot();
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
  });

  it('pauses while the user is using the bound window', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    host.active = '42';
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Paused: the user is using "粤就业"/);
  });

  it('trips and stops for good if an action ever takes focus', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    host.activate = true;
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/took the user's focus \(focus was restored\)/);
    host.activate = false;
    await expect(d.snapshot()).rejects.toThrow(/Stopped for safety/);
  });

  it('requires a fresh snapshot for refs', async () => {
    const { d } = setup();
    await d.bind('粤就业');
    await expect(d.click('w1')).rejects.toThrow(/Take a desktop_snapshot first/);
  });
});
