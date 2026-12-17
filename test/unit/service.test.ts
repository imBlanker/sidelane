import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { INSTRUCTIONS } from '../../src/mcp.js';
import { signalDecision } from '../../src/native/linux.js';
import type { ActivityReport, NativeHost, Renderable, WindowInfo } from '../../src/native/protocol.js';
import { DesktopService, RemoteHost, serviceAddress } from '../../src/native/service.js';

class FakeHost implements NativeHost {
  readonly platform = 'fake';
  calls: string[] = [];
  closed = false;
  async windows(): Promise<WindowInfo[]> {
    return [
      { id: '42', title: '粤就业', app: 'WeChatAppEx.exe', pid: 7, minimized: false },
      { id: '43', title: '粤聚英才', app: 'WeChatAppEx.exe', pid: 7, minimized: false },
    ];
  }
  async focusState() {
    return { activeWindowId: null };
  }
  async coverage() {
    return { minimized: false, coveredPercent: 0, coveredBy: [] };
  }
  async snapshot(id: string) {
    this.calls.push(`snapshot ${id}`);
    return { title: id, nodes: [] };
  }
  async click() {
    return { guard: { targetActivated: false, userInputDuring: false, restored: false } };
  }
  async setValue() {
    return { guard: { targetActivated: false, userInputDuring: false, restored: false } };
  }
  async readValue() {
    return '';
  }
  async screenshot() {
    return { png: '' };
  }
  async ensureRenderable(id: string): Promise<Renderable> {
    this.calls.push(`ghost ${id}`);
    return { ghosted: true, wasMinimized: true, coveredPercent: 100, userActivatedMeanwhile: false };
  }
  async release(id: string) {
    this.calls.push(`release ${id}`);
  }
  async activity(ids: string[]): Promise<ActivityReport> {
    return { available: true, userIdleMs: 0, windows: Object.fromEntries(ids.map((i) => [i, { userMsAgo: null, programMsAgo: null, program: null }])) };
  }
  close() {
    this.closed = true;
  }
}

const address = () =>
  process.platform === 'win32' ? `\\\\.\\pipe\\sidelane-test-${randomBytes(6).toString('hex')}` : `\0sidelane-test-${randomBytes(6).toString('hex')}`;

const running: DesktopService[] = [];
const clients: RemoteHost[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of running.splice(0)) await s.stop().catch(() => {});
});

async function start(addr: string, host: FakeHost, opts: { idleExitMs?: number; onExit?: () => void } = {}) {
  const s = new DesktopService({ address: addr, token: 'secret-token-123456', createHost: async () => host, preview: true, log: () => {}, ...opts });
  await s.listen();
  running.push(s);
  return s;
}

async function client(addr: string, label: string, token = 'secret-token-123456') {
  const c = await RemoteHost.connect({ address: addr, token, label, spawn: async () => {}, connectTimeoutMs: 2_000 });
  clients.push(c);
  return c;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('shared desktop service', () => {
  it('refuses sessions without the token', async () => {
    const addr = address();
    await start(addr, new FakeHost());
    await expect(client(addr, 'intruder', 'wrong-token-xxxxxxxx')).rejects.toThrow(/unauthorized/);
  });

  it('gives a window to one agent session at a time', async () => {
    const addr = address();
    const host = new FakeHost();
    await start(addr, host);
    const a = await client(addr, 'Claude Code, pid 1');
    const b = await client(addr, 'Codex, pid 2');
    expect(a.platform).toBe('fake');
    expect(typeof a.ensureRenderable).toBe('function');
    await a.lease('42', '粤就业');
    await expect(b.lease('42', '粤就业')).rejects.toThrow(/IN_USE: another agent session \(Claude Code, pid 1\)/);
    const seen = await b.windows();
    expect(seen.find((w) => w.id === '42')?.heldBy).toBe('Claude Code, pid 1');
    expect(seen.find((w) => w.id === '43')?.heldBy).toBeUndefined();
    expect((await a.windows()).find((w) => w.id === '42')?.heldBy).toBeUndefined(); // not "held" for its holder
    await expect(b.snapshot('42', 10)).rejects.toThrow(/IN_USE/);
    await expect(b.snapshot('43', 10)).rejects.toThrow(/NOT_LEASED/);
    await a.snapshot('42', 10);
    expect(host.calls).toEqual(['snapshot 42']);
    await b.lease('43', '粤聚英才'); // other windows stay free
  });

  it('gives the windows of a session that went away back at once', async () => {
    const addr = address();
    const host = new FakeHost();
    await start(addr, host);
    const a = await client(addr, 'A');
    const b = await client(addr, 'B');
    await a.lease('42', '粤就业');
    await a.ensureRenderable!('42');
    a.close();
    await wait(100);
    expect(host.calls).toContain('release 42');
    await b.lease('42', '粤就业');
  });

  it('only reports activity of the windows the session holds', async () => {
    const addr = address();
    await start(addr, new FakeHost());
    const a = await client(addr, 'A');
    await a.lease('42', '粤就业');
    const r = await a.activity!(['42', '43']);
    expect(Object.keys(r.windows)).toEqual(['42']);
  });

  it('exits by itself after the last session left, closing the helper', async () => {
    const addr = address();
    const host = new FakeHost();
    let exited = false;
    await start(addr, host, { idleExitMs: 50, onExit: () => (exited = true) });
    const a = await client(addr, 'A');
    await a.windows();
    a.close();
    await wait(300);
    expect(exited).toBe(true);
    expect(host.closed).toBe(true);
  });

  it('re-acquires its windows when the service restarts', async () => {
    const addr = address();
    const s1 = await start(addr, new FakeHost());
    const a = await client(addr, 'A');
    await a.lease('42', '粤就业');
    await s1.stop();
    running.splice(running.indexOf(s1), 1);
    const host2 = new FakeHost();
    await start(addr, host2);
    await wait(50);
    await a.snapshot('42', 10);
    expect(host2.calls).toEqual(['snapshot 42']);
  });

  it('is one service per user, Sidelane home, version and desktop session', () => {
    const base = serviceAddress('/h', '1.0.0', { DBUS_SESSION_BUS_ADDRESS: 'unix:a' });
    expect(serviceAddress('/h', '1.0.0', { DBUS_SESSION_BUS_ADDRESS: 'unix:a' })).toBe(base);
    expect(serviceAddress('/h', '1.0.1', { DBUS_SESSION_BUS_ADDRESS: 'unix:a' })).not.toBe(base);
    expect(serviceAddress('/other', '1.0.0', { DBUS_SESSION_BUS_ADDRESS: 'unix:a' })).not.toBe(base);
    expect(serviceAddress('/h', '1.0.0', { DBUS_SESSION_BUS_ADDRESS: 'unix:b' })).not.toBe(base);
    expect(join(tmpdir(), 'x')).toBeTruthy();
  });
});

describe('Linux consent notification', () => {
  it('reads the answer to our notification only', () => {
    const line = (s: string) => `/org/freedesktop/Notifications: org.freedesktop.Notifications.${s}`;
    expect(signalDecision(line("ActionInvoked (uint32 7, 'allow-always')"), '7')).toBe('allow-always');
    expect(signalDecision(line("ActionInvoked (uint32 8, 'allow-always')"), '7')).toBeNull();
    expect(signalDecision(line("ActionInvoked (uint32 7, 'something-else')"), '7')).toBeNull();
    expect(signalDecision(line('NotificationClosed (uint32 7, uint32 1)'), '7')).toBe('timeout');
    expect(signalDecision(line('NotificationClosed (uint32 7, uint32 2)'), '7')).toBe('deny-once');
    expect(signalDecision(line("ActionInvoked (uint32 7, 'allow-once')"), null)).toBeNull();
  });
});

describe('MCP instructions', () => {
  it('fit the 4096-character budget some clients cut descriptions and instructions to', () => {
    expect(INSTRUCTIONS.length).toBeLessThan(4000);
  });
});
