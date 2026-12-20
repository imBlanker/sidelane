import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConsentStore } from '../../src/native/consent.js';
import { renderNative } from '../../src/native/render.js';
import { DesktopSession } from '../../src/native/desktop.js';
import type {
  ActivityReport,
  ConsentDecision,
  ConsentRequest,
  Coverage,
  Expect,
  FocusState,
  Guard,
  NativeHost,
  NativeNodeWithStates,
  NodeRole,
  NodeStates,
  Renderable,
  ScrollDetail,
  ScrollOp,
  WindowActivity,
  WindowInfo,
} from '../../src/native/protocol.js';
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
  /** Next answers of the user to permission prompts. */
  answers: ConsentDecision[] = [];
  prompts: ConsentRequest[] = [];
  activityOf: Record<string, WindowActivity> = {};
  leases = new Set<string>();
  leaseError: string | null = null;
  extra: Partial<WindowInfo> = {};
  private log(cmd: string, ...args: unknown[]) {
    this.calls.push({ cmd, args });
  }
  private guard(): { guard: Guard } {
    return { guard: { targetActivated: this.activate, userInputDuring: false, restored: true } };
  }
  async windows(query?: string): Promise<WindowInfo[]> {
    const win = { id: '42', title: '粤就业', app: 'WeChatAppEx.exe', pid: 7, exePath: 'C:\\WeChat\\WeChatAppEx.exe', minimized: this.hidden.has('42'), ...this.extra };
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
  scrolls: ScrollOp[] = [];
  async scroll(windowId: string, op: ScrollOp): Promise<{ guard: Guard; detail?: ScrollDetail }> {
    this.log('scroll', windowId, op);
    this.scrolls.push(op);
    return { ...this.guard(), detail: op.kind === 'pick' ? { centered: this.scrolls.length > 1, offsetPx: this.scrolls.length > 1 ? 0 : 40 } : { moved: true, pixels: 500 } };
  }
  async askConsent(req: ConsentRequest): Promise<ConsentDecision> {
    this.prompts.push(req);
    return this.answers.shift() ?? 'timeout';
  }
  async activity(ids: string[]): Promise<ActivityReport> {
    return { available: true, userIdleMs: 0, windows: Object.fromEntries(ids.map((i) => [i, this.activityOf[i] ?? { userMsAgo: null, programMsAgo: null, program: null }])) };
  }
  async lease(windowId: string): Promise<void> {
    if (this.leaseError) throw new Error(this.leaseError);
    this.leases.add(windowId);
  }
  async unlease(windowId: string): Promise<void> {
    this.leases.delete(windowId);
  }
  close() {}
}

function setup(opts: { answers?: ConsentDecision[]; store?: ConsentStore; mode?: 'ask' | 'allow' } = {}) {
  const host = new FakeHost();
  host.answers = opts.answers ?? ['allow-once', 'allow-once', 'allow-once'];
  const store = opts.store ?? new ConsentStore(join(mkdtempSync(join(tmpdir(), 'sl-consent-')), 'consent.json'));
  let t = 0;
  const timers: Array<{ fn: () => void; at: number; dead: boolean }> = [];
  const d = new DesktopSession(async () => host, mergePolicy({}), {
    sleep: async (ms) => void (t += ms),
    now: () => t,
    conflictWaitMs: 3000,
    releaseAfterMs: 20_000,
    consent: { mode: opts.mode ?? 'ask', timeoutMs: 120_000, store },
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
  return { host, d, advance, store, time: () => t };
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

  it('does not report a failed read as successful verification of empty input', async () => {
    const { d, host } = setup();
    await d.bind('粤就业');
    host.readValue = async () => { throw new Error('not readable'); };
    const ref = refOf(await d.snapshot(), /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/);
    expect(await d.type(ref, '')).not.toMatch(/reads back the new value/);
  });

  it('blocks a concurrent Save while a write is awaiting verification', async () => {
    const { d, host } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const writing = d.type(refOf(snap, /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/), '测试');
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Typing in progress/);
    await writing;
    expect(host.calls.some(c => c.cmd === 'click')).toBe(false);
  });

  it('stops and drops leases on partial Xwayland typing instead of using an old Send ref', async () => {
    const { d, host } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    host.setValue = async () => { throw new Error('XWAYLAND_STOP: user took focus'); };
    await expect(d.type(refOf(snap, /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/), '测试')).rejects.toThrow(/Stopped/);
    expect(host.leases.size).toBe(0);
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Unknown ref/);
    expect(host.calls.some(c => c.cmd === 'click')).toBe(false);
  });

  it('fails on a delayed Xwayland readback mismatch and invalidates old refs', async () => {
    const { d, host } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const set = host.setValue.bind(host);
    host.setValue = async (...args) => ({ ...await set(...args), inputBackend: 'xwayland' });
    await expect(d.type(refOf(snap, /textbox "职位名称"[^\n]*\[ref=(w\d+)\]/), '测试')).rejects.toThrow(/readback failed/);
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/Unknown ref/);
  });

  it('asks before a final submission; refuses read-only pickers, password fields, text-field taps and window controls', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    await expect(d.click(refOf(snap, /text "投递简历" \[ref=(w\d+)\]/))).rejects.toThrow(/Not done: .*user's decision.*ask them/s);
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
describe('DesktopSession: the user decides which apps an agent may operate', () => {
  it('asks once per app and session; a second window of the same app is not asked again', async () => {
    const { host, d } = setup({ answers: ['allow-once'] });
    await d.bind('粤就业', undefined, { reason: '填写简历' });
    expect(host.prompts).toHaveLength(1);
    expect(host.prompts[0]).toMatchObject({ app: 'WeChatAppEx.exe', exePath: 'C:\\WeChat\\WeChatAppEx.exe', title: '粤就业', reason: '填写简历' });
    await d.bind('粤聚英才', undefined, { add: true });
    expect(host.prompts).toHaveLength(1);
  });

  it('remembers "always allow" across sessions, but not a one-time allow', async () => {
    const first = setup({ answers: ['allow-always'] });
    await first.d.bind('粤就业');
    expect(first.store.list()).toHaveLength(1);
    const second = setup({ store: first.store, answers: [] });
    await second.d.bind('粤就业');
    expect(second.host.prompts).toHaveLength(0);
    const once = setup({ answers: ['allow-once'] });
    await once.d.bind('粤就业');
    expect(once.store.list()).toHaveLength(0);
  });

  it('a refusal stops the bind; "always deny" is remembered and refused without asking', async () => {
    const a = setup({ answers: ['deny-once'] });
    await expect(a.d.bind('粤就业')).rejects.toThrow(/declined.*Do not retry/);
    expect(a.store.list()).toHaveLength(0);
    expect(a.host.leases.size).toBe(0); // the lease is given back
    const b = setup({ answers: ['deny-always'] });
    await expect(b.d.bind('粤就业')).rejects.toThrow(/does not allow Sidelane to operate WeChatAppEx.exe/);
    const c = setup({ store: b.store, answers: [] });
    await expect(c.d.bind('粤就业')).rejects.toThrow(/does not allow/);
    expect(c.host.prompts).toHaveLength(0);
  });

  it('no answer in time: refused, nothing saved, the agent is told where the prompt is', async () => {
    const { d, store } = setup({ answers: ['timeout'] });
    await expect(d.bind('粤就业')).rejects.toThrow(/did not answer.*nothing was saved.*corner of their screen/s);
    expect(store.list()).toHaveLength(0);
  });

  it('a revocation applies to the very next action and releases the window', async () => {
    const { host, d, store } = setup();
    host.hidden.add('42');
    await d.bind('粤就业');
    const snap = await d.snapshot();
    store.set(ConsentStore.appId({ exePath: 'C:\\WeChat\\WeChatAppEx.exe', app: 'WeChatAppEx.exe' }), {
      decision: 'deny',
      app: 'WeChatAppEx.exe',
      exePath: 'C:\\WeChat\\WeChatAppEx.exe',
    });
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(/does not allow/);
    expect(host.ghosts.size).toBe(0);
    expect(host.leases.size).toBe(0);
    expect(host.calls.some((c) => c.cmd === 'click')).toBe(false);
  });

  it('mode "allow" never asks', async () => {
    const { host, d } = setup({ mode: 'allow', answers: [] });
    await d.bind('粤就业');
    expect(host.prompts).toHaveLength(0);
  });
});

describe('DesktopSession: remote consent', () => {
  it('requires session consent even on an unattended host; revocation still wins', async () => {
    const { host, store } = setup();
    const app = { app: 'qq', exePath: '/opt/QQ/qq' };
    host.extra = app;
    const id = ConsentStore.appId(app);
    store.set(id, { ...app, decision: 'allow' });
    let asks = 0;
    const d = new DesktopSession(async () => host, mergePolicy({}), {
      consent: { mode: 'allow', timeoutMs: 120_000, store },
      remotePrompt: async req => { expect(req.exePath).toBe(app.exePath); asks++; return 'allow-once'; },
    });
    await d.bind('粤就业');
    await d.unbind();
    await d.bind('粤就业');
    expect(asks).toBe(1);
    expect(host.prompts).toHaveLength(0);
    store.set(id, { ...app, decision: 'deny' });
    await expect(d.snapshot()).rejects.toThrow(/does not allow/);
    await expect(d.bind('粤就业')).rejects.toThrow(/does not allow/);
    expect(asks).toBe(1);
    expect(host.leases.size).toBe(0);
  });

  it('no fallback, persistence or leaked lease on refusal, missing identity or disconnect', async () => {
    const { host, store } = setup();
    const d = new DesktopSession(async () => host, mergePolicy({}), {
      consent: { mode: 'ask', timeoutMs: 120_000, store },
      remotePrompt: async req => {
        if (req.reason === 'offline') throw new Error('disconnected');
        return 'deny-once';
      },
    });
    await expect(d.bind('粤就业')).rejects.toThrow(/declined/);
    await expect(d.bind('粤就业', undefined, { reason: 'offline' })).rejects.toThrow(/disconnected/);
    host.extra = { exePath: undefined };
    await expect(d.bind('粤就业')).rejects.toThrow(/verified executable/);
    expect(host.prompts).toHaveLength(0);
    expect(host.leases.size).toBe(0);
    expect(store.list()).toEqual([]);
  });
});

describe('DesktopSession: one window, one agent', () => {
  it('leases the window on bind and gives it back on unbind and close', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    expect([...host.leases]).toEqual(['42']);
    await d.unbind();
    expect(host.leases.size).toBe(0);
    await d.bind('粤就业');
    await d.close();
    expect(host.leases.size).toBe(0);
  });

  it('refuses windows another agent session uses, and admin windows, without asking the user', async () => {
    const a = setup();
    a.host.leaseError = 'IN_USE: another agent session (Claude Code, pid 9) is using this window.';
    await expect(a.d.bind('粤就业')).rejects.toThrow(/another agent session \(Claude Code, pid 9\).*Wait, or ask the user/);
    expect(a.host.prompts).toHaveLength(0);
    const b = setup();
    b.host.extra = { heldBy: 'Codex, pid 5' };
    expect(await b.d.listWindows()).toMatch(/in use by another agent session/);
    await expect(b.d.bind('粤就业')).rejects.toThrow(/in use by another agent session \(Codex, pid 5\)/);
    const c = setup();
    c.host.extra = { elevated: true };
    await expect(c.d.bind('粤就业')).rejects.toThrow(/administrator rights/);
    expect(c.host.leases.size).toBe(0);
  });

  it('a failed bind does not drop the windows already bound', async () => {
    const { host, d } = setup({ answers: ['allow-once', 'deny-once'] });
    host.extra = {};
    await d.bind('粤就业');
    host.extra = { exePath: 'C:\\Other\\Other.exe', app: 'Other.exe' };
    await expect(d.bind('粤聚英才')).rejects.toThrow(/declined/);
    expect(await d.status()).toMatch(/1 bound window/);
  });
});

describe('DesktopSession: the user or another program touched the window', () => {
  it('reports input that happened after the last look, and refuses to act on old refs', async () => {
    const { host, d, time, advance } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const save = refOf(snap, /text "保存" \[ref=(w\d+)\]/);
    await advance(3_000);
    host.activityOf['42'] = { userMsAgo: 1_000, programMsAgo: null, program: null };
    await expect(d.click(save)).rejects.toThrow(/The user pressed keys or clicked in A "粤就业".*refs were reset/s);
    expect(host.calls.some((c) => c.cmd === 'click')).toBe(false);
    await expect(d.click(save)).rejects.toThrow(/Unknown ref/);
    const again = await d.snapshot();
    expect(again).not.toMatch(/pressed keys/); // already reported
    expect(await d.click(refOf(again, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Tapped 保存/);
    expect(time()).toBeGreaterThan(0);
  });

  it('input from before the last look does not count', async () => {
    const { host, d, advance } = setup();
    await advance(10_000);
    await d.bind('粤就业');
    host.activityOf['42'] = { userMsAgo: 5_000, programMsAgo: null, program: null }; // before the bind
    const snap = await d.snapshot();
    expect(snap).not.toMatch(/pressed keys/);
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Tapped/);
  });

  it('names another automation program that sent input, and asks for one tool per window', async () => {
    const { host, d, advance } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    await advance(2_000);
    host.activityOf['42'] = { userMsAgo: null, programMsAgo: 500, program: 'DeepSeek Harness computer use' };
    await expect(d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).rejects.toThrow(
      /DeepSeek Harness computer use sent input to A "粤就业".*never operate one window with two automation tools/s,
    );
  });
});

describe('ConsentStore', () => {
  it('identifies apps by exact executable path (case-insensitive on Windows) and forgets by name', () => {
    const s = new ConsentStore(join(mkdtempSync(join(tmpdir(), 'sl-cs-')), 'consent.json'));
    const id = ConsentStore.appId({ exePath: 'C:/Program Files/Tencent/WeChat/WeChatAppEx.exe', app: 'x' }, 'win32');
    expect(id).toBe('c:\\program files\\tencent\\wechat\\weChatAppEx.exe'.toLowerCase());
    expect(ConsentStore.appId({ exePath: '/usr/bin/Foo', app: 'x' }, 'linux')).toBe('/usr/bin/Foo');
    expect(ConsentStore.appId({ app: 'gedit' }, 'linux')).toBe('app:gedit');
    s.set(id, { decision: 'allow', app: 'WeChatAppEx.exe', exePath: 'C:/Program Files/Tencent/WeChat/WeChatAppEx.exe' });
    expect(s.get(id)?.decision).toBe('allow');
    expect(s.remove('wechatappex.exe')).toEqual([id]);
    expect(s.get(id)).toBeNull();
  });

  it('a damaged file never grants anything', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'sl-cs-')), 'consent.json');
    writeFileSync(p, '{ not json');
    expect(() => new ConsentStore(p).get('x')).toThrow(/Cannot read/);
  });
});

describe('DesktopSession: background scrolling and pickers', () => {
  it('scrolls an element into view, or the window by pages, through the host (never the mouse)', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const save = refOf(snap, /text "保存" \[ref=(w\d+)\]/);
    expect(await d.scroll({ ref: save, align: 'top' })).toMatch(/Scrolled 保存 into view in A\. Focus untouched/);
    expect(host.scrolls[0]).toMatchObject({ kind: 'intoView', ref: '1.3', align: 'top', expect: { role: 'text', name: '保存' } });
    expect(await d.scroll({ direction: 'down', pages: 2 })).toMatch(/Scrolled A down by about 500 px/);
    expect(host.scrolls[1]).toEqual({ kind: 'by', direction: 'down', pages: 2 });
    await expect(d.scroll({})).rejects.toThrow(/Give a ref .* or a direction/);
  });

  it('picks in a picker in two passes (the second one corrects a stale first measurement)', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const r = await d.pick(refOf(snap, /text "选择" \[ref=(w\d+)\]/));
    expect(host.scrolls.map((s) => s.kind)).toEqual(['pick', 'pick']);
    expect(r).toMatch(/now sits on the selection row/);
    expect(r).toMatch(/confirm button \(确定\)/);
  });

  it('scrolling follows the same rules as actions: pause for the user, outside input resets refs', async () => {
    const { host, d, advance } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    host.active = '42';
    await expect(d.scroll({ direction: 'down' })).rejects.toThrow(/Paused: the user is using/);
    host.active = 'other';
    await advance(2_000);
    host.activityOf['42'] = { userMsAgo: 500, programMsAgo: null, program: null };
    await expect(d.pick(refOf(snap, /text "选择" \[ref=(w\d+)\]/))).rejects.toThrow(/refs were reset/);
    expect(host.scrolls).toHaveLength(0);
  });
});

describe('final submission: the user decides in the conversation', () => {
  it('without the user\'s words: nothing is done and the agent is told to ask', async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const submit = refOf(snap, /text "投递简历" \[ref=(w\d+)\]/);
    await expect(d.click(submit)).rejects.toThrow(/ask them .*wait/s);
    await expect(d.click(submit, { userInstruction: ' ' })).rejects.toThrow(/Not done/);
    expect(host.calls.some((c) => c.cmd === 'click')).toBe(false);
  });

  it("with the user's explicit words: submitted, and their words are reported back", async () => {
    const { host, d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    const r = await d.click(refOf(snap, /text "投递简历" \[ref=(w\d+)\]/), { userInstruction: '填好了就直接投递简历' });
    expect(r).toMatch(/Final submission done on the user's instruction: "填好了就直接投递简历"/);
    expect(host.calls.filter((c) => c.cmd === 'click')).toHaveLength(1);
  });

  it('mode "refuse" keeps the old rule: never, whatever the agent passes', async () => {
    const host = new FakeHost();
    host.answers = ['allow-once'];
    const d = new DesktopSession(async () => host, mergePolicy({ reserved: { mode: 'refuse' } }), {
      sleep: async () => {},
      consent: { mode: 'allow', timeoutMs: 1000, store: null },
    });
    await d.bind('粤就业');
    const snap = await d.snapshot();
    await expect(d.click(refOf(snap, /text "投递简历" \[ref=(w\d+)\]/), { userInstruction: '投吧' })).rejects.toThrow(/reserved for the user personally/);
  });

  it('per-section save is never affected', async () => {
    const { d } = setup();
    await d.bind('粤就业');
    const snap = await d.snapshot();
    expect(await d.click(refOf(snap, /text "保存" \[ref=(w\d+)\]/))).toMatch(/Tapped 保存/);
  });

  it('an unknown mode is a config error', () => {
    expect(() => mergePolicy({ reserved: { mode: 'sometimes' as never } })).toThrow(/ask-user \| refuse/);
  });
});

describe('several windows with the same title (e.g. QQ: all "QQ")', () => {
  it('binds the one given by id, and lists ids when the title is ambiguous', async () => {
    const { host, d } = setup();
    const real = host.windows.bind(host);
    host.windows = async (q?: string) => (await real()).map((w) => ({ ...w, title: 'QQ' })).filter((w) => !q || w.title.includes(q));
    await expect(d.bind('QQ')).rejects.toThrow(/Ambiguous: 2 windows match[\s\S]*id=42[\s\S]*id=43/);
    expect(await d.bind('QQ', undefined, { id: '43' })).toMatch(/Bound A = "QQ" \(WeChatAppEx.exe, id=43\)/);
    await expect(d.bind('QQ', undefined, { id: '99' })).rejects.toThrow(/No window/);
  });
});
