import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { INSTRUCTIONS } from '../../src/mcp.js';
import { signalDecision } from '../../src/native/linux.js';
import type { ActivityReport, NativeHost, Renderable, WindowInfo } from '../../src/native/protocol.js';
import { RemoteBridge, RemoteHost, ServiceClient, SidelaneService, serviceAddress, type ServiceOptions } from '../../src/native/service.js';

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

const running: SidelaneService[] = [];
const conns: ServiceClient[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) c.close();
  for (const s of running.splice(0)) await s.stop().catch(() => {});
});

async function start(addr: string, host: FakeHost, opts: Partial<ServiceOptions> = {}) {
  const s = new SidelaneService({ address: addr, token: 'secret-token-123456', createHost: async () => host, preview: true, log: () => {}, graceMs: 50, ...opts });
  await s.listen();
  running.push(s);
  return s;
}

function session(addr: string, label: string, token = 'secret-token-123456', sessionId = `${label}-${randomBytes(4).toString('hex')}`) {
  const c = new ServiceClient({ address: addr, token, sessionId, label, spawn: async () => {}, connectTimeoutMs: 2_000 });
  conns.push(c);
  return c;
}

async function client(addr: string, label: string, token?: string) {
  const c = session(addr, label, token);
  const h = await RemoteHost.create(c);
  return Object.assign(h, { close: () => c.close() });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('shared desktop service', () => {
  it('refuses sessions without the token', async () => {
    const addr = address();
    await start(addr, new FakeHost());
    await expect(session(addr, 'intruder', 'wrong-token-xxxxxxxx').ensure()).rejects.toThrow(/unauthorized/);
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

  it('gives the windows of a session that went away back (after the short grace period)', async () => {
    const addr = address();
    const host = new FakeHost();
    await start(addr, host);
    const a = await client(addr, 'A');
    const b = await client(addr, 'B');
    await a.lease('42', '粤就业');
    await a.ensureRenderable!('42');
    a.close();
    await wait(300);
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

  it('is one service per user, Sidelane home and version - whatever environment the MCP client passes', () => {
    const keep = { ...process.env };
    try {
      const base = serviceAddress('/h', '1.0.0');
      // MCP clients that start servers with a minimal environment must still reach the same service.
      for (const k of ['DBUS_SESSION_BUS_ADDRESS', 'WAYLAND_DISPLAY', 'DISPLAY']) delete process.env[k];
      expect(serviceAddress('/h', '1.0.0')).toBe(base);
      Object.assign(process.env, { DBUS_SESSION_BUS_ADDRESS: 'unix:x', WAYLAND_DISPLAY: 'wayland-9', DISPLAY: ':9' });
      expect(serviceAddress('/h', '1.0.0')).toBe(base);
      expect(serviceAddress('/h', '1.0.1')).not.toBe(base);
      expect(serviceAddress('/other', '1.0.0')).not.toBe(base);
      expect(join(tmpdir(), 'x')).toBeTruthy();
    } finally {
      process.env = keep;
    }
  });

  it('retries in the background when the first connection fails', async () => {
    const addr = address();
    const c = session(addr, 'late');
    let spawned = 0;
    Object.assign(c as unknown as { o: { spawn: () => Promise<void>; connectTimeoutMs: number } }).o.spawn = async () => {
      spawned++;
    };
    await expect(c.ensure()).rejects.toThrow(/did not start/);
    await start(addr, new FakeHost());
    for (let i = 0; i < 40 && !c.connected; i++) await wait(100);
    expect(c.connected).toBe(true);
    expect(spawned).toBeGreaterThan(0);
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

/** Stands in for the extension's connection: records requests, lets the test fire events. */
class FakeExtBridge extends EventEmitter {
  connected = true;
  requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  async waitForConnection() {
    return this.connected;
  }
  async request<T>(method: string, params?: unknown): Promise<T> {
    this.requests.push({ method, params: params as Record<string, unknown> });
    return { echo: params } as T;
  }
  fire(name: string, data: unknown) {
    this.emit('event', name, data);
  }
}

describe('shared service: the browser', () => {
  it('names the session on every request; an agent cannot pick another domain', async () => {
    const addr = address();
    const ext = new FakeExtBridge();
    await start(addr, new FakeHost(), { bridge: ext });
    const a = session(addr, 'Claude Code', undefined, 'session-A');
    const bridge = new RemoteBridge(a);
    expect(await bridge.waitForConnection(2_000)).toBe(true);
    const r = await bridge.request<{ echo: Record<string, unknown> }>('agent.tabs', { domain: 'session-B', x: 1 });
    expect(r.echo).toEqual({ domain: 'session-A', label: 'Claude Code', x: 1 });
    await expect(bridge.request('domain.retain', { domains: [] })).rejects.toThrow(/not allowed/);
  });

  it('delivers extension events only to their domain (global ones to everybody)', async () => {
    const addr = address();
    const ext = new FakeExtBridge();
    await start(addr, new FakeHost(), { bridge: ext });
    const got = { A: [] as string[], B: [] as string[] };
    for (const id of ['A', 'B'] as const) {
      const b = new RemoteBridge(session(addr, id, undefined, id));
      b.on('event', (name: string) => got[id].push(name));
      await b.waitForConnection(2_000);
    }
    ext.fire('confirm.result', { id: 'x', approved: true, domain: 'A' });
    ext.fire('control.changed', { control: 'human', domain: 'B' });
    ext.fire('user.revoked', {});
    ext.fire('domain.adopted', { tabId: 1 }); // no domain: nobody
    await wait(100);
    expect(got.A).toEqual(['confirm.result', 'user.revoked']);
    expect(got.B).toEqual(['control.changed', 'user.revoked']);
  });

  it('releases the domain of a session that went away; a reconnecting session keeps it', async () => {
    const addr = address();
    const ext = new FakeExtBridge();
    await start(addr, new FakeHost(), { bridge: ext });
    const a1 = session(addr, 'A', undefined, 'same-session');
    await a1.ensure();
    const a2 = session(addr, 'A', undefined, 'same-session'); // e.g. after a hiccup: replaces a1
    await a2.ensure();
    await wait(100);
    expect(ext.requests.filter((r) => r.method === 'domain.release')).toHaveLength(0);
    a2.close();
    await wait(150);
    expect(ext.requests.filter((r) => r.method === 'domain.release').map((r) => r.params.domain)).toEqual(['same-session']);
  });

  it('after the extension (re)connects, keeps only the domains of live sessions', async () => {
    const addr = address();
    const ext = new FakeExtBridge();
    await start(addr, new FakeHost(), { bridge: ext, retainDelayMs: 50 });
    await session(addr, 'A', undefined, 'live-1').ensure();
    ext.emit('connected');
    await wait(200);
    expect(ext.requests.find((r) => r.method === 'domain.retain')?.params).toEqual({ domains: ['live-1'] });
  });

  it('says why the browser is unavailable', async () => {
    const addr = address();
    const ext = Object.assign(new FakeExtBridge(), { connected: false, listenError: 'listen EADDRINUSE 127.0.0.1:47821' });
    await start(addr, new FakeHost(), { bridge: ext });
    const b = new RemoteBridge(session(addr, 'A'));
    expect(await b.waitForConnection(300)).toBe(false);
    await expect(b.request('agent.tabs')).rejects.toThrow(/could not listen on its port.*EADDRINUSE/);
  });
});

describe('shared service: a short interruption costs nothing', () => {
  it('a session that reconnects within the grace period keeps its windows and its browser domain', async () => {
    const addr = address();
    const host = new FakeHost();
    const ext = new FakeExtBridge();
    await start(addr, host, { bridge: ext, graceMs: 500 });
    const first = session(addr, 'A', undefined, 'session-X');
    const h1 = await RemoteHost.create(first);
    await h1.lease('42', '粤就业');
    first.close();
    await wait(100);
    const other = await client(addr, 'B');
    expect((await other.windows()).find((w) => w.id === '42')?.heldBy).toBe('A'); // still held meanwhile
    const again = session(addr, 'A', undefined, 'session-X');
    const h2 = await RemoteHost.create(again);
    await h2.snapshot('42', 10); // the lease moved to the new connection
    await wait(600);
    expect(host.calls).not.toContain('release 42');
    expect(ext.requests.some((r) => r.method === 'domain.release')).toBe(false);
  });

  it('after the grace period, the windows are given back and the domain released', async () => {
    const addr = address();
    const host = new FakeHost();
    const ext = new FakeExtBridge();
    await start(addr, host, { bridge: ext, graceMs: 100 });
    const c = session(addr, 'A', undefined, 'session-Y');
    const h = await RemoteHost.create(c);
    await h.lease('42', '粤就业');
    await h.ensureRenderable!('42');
    c.close();
    await wait(50);
    expect(host.calls).not.toContain('release 42');
    await wait(200);
    expect(host.calls).toContain('release 42');
    expect(ext.requests.find((r) => r.method === 'domain.release')?.params.domain).toBe('session-Y');
  });

  it('a request sent while the hello is still pending waits for it (never mistaken for a bad hello)', async () => {
    const addr = address();
    await start(addr, new FakeHost(), { bridge: new FakeExtBridge() });
    const c = session(addr, 'A');
    const bridge = new RemoteBridge(c);
    const [a, b] = await Promise.all([bridge.request('agent.tabs'), RemoteHost.create(c).then((h) => h.windows())]);
    expect(a).toBeTruthy();
    expect(b).toHaveLength(2);
  });
});
