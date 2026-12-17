import { describe, expect, it } from 'vitest';
import { renderNative } from '../../src/native/render.js';
import { DesktopSession } from '../../src/native/desktop.js';
import type { Coverage, Expect, FocusState, Guard, NativeHost, NativeNodeWithStates, NodeRole, NodeStates, Renderable, WindowInfo } from '../../src/native/protocol.js';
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
  hidden = new Set<string>(); // minimized or covered windows
  ghosts = new Set<string>();
  activate = false;
  userOpened = false;
  private log(cmd: string, ...args: unknown[]) {
    this.calls.push({ cmd, args });
  }
  private guard(): { guard: Guard } {
    return { guard: { targetActivated: this.activate, userInputDuring: false, restored: true } };
  }
  async windows(query?: string): Promise<WindowInfo[]> {
    const win = { id: '42', title: '粤就业', app: 'WeChatAppEx.exe', pid: 7, minimized: this.hidden.has('42') };
    return [win, { ...win, id: '43', title: '粤聚英才', minimized: this.hidden.has('43') }].filter((w) => !query || w.title.includes(query));
  }
  async focusState(): Promise<FocusState> {
    return { activeWindowId: this.active };
  }
  async coverage(): Promise<Coverage> {
    return { minimized: false, coveredPercent: 0, coveredBy: [] };
  }
  async snapshot(windowId: string) {
    this.log('snapshot', windowId);
    return { title: windowId === '42' ? '粤就业' : '粤聚英才', nodes: PAGE };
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
  async ensureRenderable(windowId: string): Promise<Renderable> {
    this.log('ensureRenderable', windowId);
    const wasHidden = this.hidden.has(windowId);
    if (wasHidden) this.ghosts.add(windowId);
    const r = { ghosted: this.ghosts.has(windowId), wasMinimized: wasHidden, coveredPercent: null, userActivatedMeanwhile: this.userOpened };
    this.userOpened = false;
    return r;
  }
  async release(windowId: string): Promise<void> {
    this.log('release', windowId);
    this.ghosts.delete(windowId);
  }
  close() {}
}

function setup() {
  const host = new FakeHost();
  let t = 0;
  const timers: Array<{ fn: () => void; at: number; dead: boolean }> = [];
  const d = new DesktopSession(async () => host, mergePolicy({}), {
    sleep: async (ms) => void (t += ms),
    now: () => t,
    conflictWaitMs: 3000,
    releaseAfterMs: 20_000,
    setTimer: (fn, ms) => {
      const timer = { fn, at: t + ms, dead: false };
      timers.push(timer);
      return { cancel: () => void (timer.dead = true) };
    },
  });
  const advance = async (ms: number) => {
    t += ms;
    for (const x of timers) if (!x.dead && x.at <= t) { x.dead = true; x.fn(); }
    await new Promise((r) => setTimeout(r, 0));
  };
  return { host, d, advance };
}
const refOf = (snap: string, re: RegExp) => re.exec(snap)![1];

describe('DesktopSession', () => {
  it('binds a window and refuses ambiguity', async () => {
    const { d } = setup();
    await expect(d.bind('粤')).rejects.toThrow(/Ambiguous/);
    expect(await d.bind('粤就业', 'WeChatAppEx.exe')).toMatch(/Bound A = "粤就业".*does not need to be visible or focused/s);
  });

  it('types and taps in the background and reports verified focus', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const r = await d.type(refOf(snap, /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/), 'AI智能体开发工程师');
    expect(r).toMatch(/Focus untouched \(verified\)/);
    expect(r).toMatch(/reads back the new value/);
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Tapped 保存 in A/);
    expect(host.calls.find((c) => c.cmd === 'setValue')!.args).toEqual(['42', '1.1.3', 'AI智能体开发工程师', { role: 'textbox' }]);
  });

  it('refuses the final submission, read-only pickers, password fields, text-field taps and window controls', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    await expect(d.click(refOf(snap, /text "投递简历" \[ref=(w\d+)\]/))).rejects.toThrow(/reserved for the user personally/);
    await expect(d.type(refOf(snap, /textbox "期望职位"[^\n]*\[ref=(w\d+)\]/), 'x')).rejects.toThrow(/read-only/);
    await expect(d.type(refOf(snap, /\[password\] \[ref=(w\d+)\]/), 'x')).rejects.toThrow(/password/);
    await expect(d.click(refOf(snap, /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/))).rejects.toThrow(/use desktop_type/);
    await expect(d.click(refOf(snap, /button "关闭" \[ref=(w\d+)\]/))).rejects.toThrow(/window controls/);
    expect(host.calls.some((c) => c.cmd === 'click' || c.cmd === 'setValue')).toBe(false);
  });

  it('works on a minimized/covered window: kept working invisibly, then restored after inactivity', async () => {
    const { host, d, advance } = setup();
    host.hidden.add('42');
    expect(await d.bind('粤就业')).toMatch(/It is minimized; that is fine/);
    const snap = await d.snapshot();
    expect(snap).toMatch(/kept working invisibly \(the user sees no change\)/);
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Focus untouched/);
    expect(host.ghosts.has('42')).toBe(true);
    expect(await d.status()).toMatch(/kept working invisibly/);
    await advance(19_000);
    expect(host.ghosts.has('42')).toBe(true); // still in use
    await advance(2_000);
    expect(host.ghosts.has('42')).toBe(false); // given back its previous state
    expect(host.calls.filter((c) => c.cmd === 'release')).toHaveLength(1);
  });

  it('restores windows on unbind and on close', async () => {
    const { host, d } = setup();
    host.hidden.add('42');
    await d.bind('粤就业');
    await d.snapshot();
    expect(await d.unbind()).toMatch(/Released 1 window/);
    expect(host.ghosts.size).toBe(0);
    await d.bind('粤就业');
    await d.snapshot();
    await d.close();
    expect(host.ghosts.size).toBe(0);
  });

  it('drives a group of windows; refs stay valid per window', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    expect(await d.bind('粤聚英才', undefined, { add: true })).toMatch(/Bound B = "粤聚英才".*Group: A="粤就业", B="粤聚英才" \(current\)/s);
    const a = await d.snapshot({ window: 'A' });
    const b = await d.snapshot({ window: '粤聚英才' });
    expect(a).toMatch(/^Window A: "粤就业"/);
    expect(b).toMatch(/^Window B: "粤聚英才"/);
    await d.click(refOf(a, /text "保存" \[ref=(w\d+)\]/)); // a ref from A still works after B's snapshot
    await d.click(refOf(b, /text "保存" \[ref=(w\d+)\]/));
    expect(host.calls.filter((c) => c.cmd === 'click').map((c) => c.args[0])).toEqual(['42', '43']);
    expect(await d.unbind('B')).toMatch(/Released B/);
    await expect(d.click(refOf(b, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Unknown ref/);
  });

  it('reports when the user opened a window meanwhile, and pauses while they use it', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    host.userOpened = true;
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/The user opened A "粤就业" meanwhile/);
    host.active = '42';
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Paused: the user is using "粤就业"/);
  });

  it('trips, restores everything and stops for good if an action ever takes focus', async () => {
    const { host, d } = setup();
    host.hidden.add('42');
    await d.bind('粤就业');
    const snap = await d.snapshot();
    host.activate = true;
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/took the user's focus \(focus was restored\)/);
    expect(host.ghosts.size).toBe(0);
    await expect(d.snapshot()).rejects.toThrow(/No window bound|Stopped for safety/);
  });

  it('requires a fresh snapshot for refs', async () => {
    const { d } = setup();
    await d.bind('粤就业');
    await expect(d.click('w1')).rejects.toThrow(/Take a desktop_snapshot first/);
  });
});