import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { BridgeLike } from '../bridge.js';
import { scopeParams, eventFor } from '../browser/scoped.js';
import type { ActivityReport, ConsentDecision, ConsentRequest, Guard, NativeHost, Renderable, ScrollDetail, ScrollOp, WindowInfo } from './protocol.js';

/**
 * The shared Sidelane service: ONE process per user and desktop session, used by every agent session
 * (MCP server). It owns what must have a single owner:
 *  - the browser bridge (the WebSocket the extension connects to): each agent session is a separate
 *    control domain in the extension - its own agent window, popups, takeover state and confirmations.
 *    The service puts the session's id on every request, so an agent can never reach another's domain,
 *    and delivers each extension event only to its domain;
 *  - the native desktop helper, with window leases: a window is used by one agent session at a time,
 *    and ghost mode, previews and the user-activity monitor have one owner;
 *  - cleanup: a session that goes away (exit, crash, kill) gets its windows given back and its browser
 *    domain released at once.
 * The service exits by itself shortly after the last session left; the helper then restores everything.
 */

const WINDOW_METHODS = new Set(['coverage', 'snapshot', 'click', 'setValue', 'readValue', 'screenshot', 'ensureRenderable', 'release', 'scroll']);
const FREE_METHODS = new Set(['windows', 'focusState', 'diagnose', 'askConsent', 'activity']);
const OPTIONAL_METHODS = ['diagnose', 'ensureRenderable', 'release', 'activity', 'askConsent', 'scroll'] as const;
/** Extension methods only the service itself may send. */
const SERVICE_ONLY_EXT_METHODS = new Set(['domain.retain']);

/**
 * Address of the service for this user, Sidelane home and version. Deliberately NOT keyed by display or
 * D-Bus variables: MCP clients often start servers with a minimal environment (the MCP SDK's default
 * whitelist, Codex), and two services for one user would fight over the browser port. (The three empty
 * fields keep the addresses of earlier versions on Windows, where those variables never existed.)
 */
export function serviceAddress(home: string, version: string): string {
  const key = createHash('sha256')
    .update([userInfo().username, home, version, '', '', ''].join('|'))
    .digest('hex')
    .slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\sidelane-${key}`;
  if (process.platform === 'linux') return `\0sidelane-${key}`; // abstract socket: no stale files
  return join(tmpdir(), `sidelane-${key}.sock`);
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type Msg = Record<string, unknown> & { id?: number; op?: string; push?: string };

/** Newline-delimited JSON on a socket. */
function lines(sock: Socket, onMsg: (m: Msg) => void): void {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (d: string) => {
    buf += d;
    if (buf.length > 64 * 1024 * 1024) sock.destroy();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onMsg(JSON.parse(line) as Msg);
      } catch {
        /* ignore garbage */
      }
    }
  });
}

function send(sock: Socket, m: unknown): void {
  if (!sock.destroyed) sock.write(JSON.stringify(m) + '\n');
}

// ===================================================================== server

interface Client {
  sock: Socket;
  sessionId: string;
  label: string;
  authed: boolean;
  /** Replaced by a newer connection of the same session: its leases moved there, nothing to clean up. */
  replaced: boolean;
  leases: Set<string>;
}

export interface ServiceOptions {
  address: string;
  token: string;
  createHost: () => Promise<NativeHost>;
  /** The browser bridge (owned by the caller, which starts and stops it); null: no browser support. */
  bridge?: (BridgeLike & { listenError?: string }) | null;
  /** Show live previews of windows kept working invisibly. */
  preview: boolean;
  log: (msg: string) => void;
  idleExitMs?: number;
  /** After the extension (re)connects, domains of sessions that did not come back are released. */
  retainDelayMs?: number;
  /** A session whose connection dropped keeps its windows and domain this long, in case it reconnects. */
  graceMs?: number;
  onExit?: () => void;
}

export class SidelaneService {
  private server: Server | null = null;
  private host: Promise<NativeHost> | null = null;
  private readonly clients = new Set<Client>();
  private readonly leases = new Map<string, Client>();
  private idleTimer: NodeJS.Timeout | null = null;
  private retainTimer: NodeJS.Timeout | null = null;
  /** Sessions whose connection dropped, cleaned up when the grace period ends (unless they come back). */
  private readonly dropping = new Map<string, { client: Client; timer: NodeJS.Timeout }>();

  constructor(private readonly o: ServiceOptions) {
    const b = o.bridge;
    if (b) {
      b.on('event', (name, data) => this.onExtEvent(name, data));
      b.on('connected', () => {
        this.broadcast({ push: 'ext.connected' });
        if (this.retainTimer) clearTimeout(this.retainTimer);
        this.retainTimer = setTimeout(() => void this.retain(), o.retainDelayMs ?? 30_000);
        this.retainTimer.unref?.();
      });
      b.on('disconnected', () => this.broadcast({ push: 'ext.disconnected' }));
    }
  }

  /** Resolves when listening; rejects with code EADDRINUSE when another service already serves this address. */
  listen(): Promise<void> {
    const server = createServer((sock) => this.accept(sock));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.o.address, () => {
        server.off('error', reject);
        this.armIdle();
        resolve();
      });
    });
  }

  private live(): Client[] {
    return [...this.clients].filter((c) => c.authed && !c.replaced);
  }

  private broadcast(m: Msg): void {
    for (const c of this.live()) send(c.sock, m);
  }

  private onExtEvent(name: string, data: unknown): void {
    for (const c of this.live()) if (eventFor(name, data, c.sessionId)) send(c.sock, { push: 'ext', name, data });
  }

  private async retain(): Promise<void> {
    const b = this.o.bridge;
    if (!b?.connected) return;
    const ids = [...this.live().map((c) => c.sessionId), ...this.dropping.keys()];
    await b.request('domain.retain', { domains: [...new Set(ids)] }).catch(() => {});
  }

  private getHost(): Promise<NativeHost> {
    this.host ??= this.o
      .createHost()
      .then(async (h) => {
        await h.configure?.({ preview: this.o.preview }).catch(() => {});
        return h;
      })
      .catch((e) => {
        this.host = null;
        throw e;
      });
    return this.host;
  }

  private accept(sock: Socket): void {
    const c: Client = { sock, sessionId: '', label: 'agent session', authed: false, replaced: false, leases: new Set() };
    this.clients.add(c);
    this.disarmIdle();
    lines(sock, (m) => void this.onMessage(c, m));
    sock.on('error', () => {});
    sock.on('close', () => void this.drop(c));
  }

  private hello(c: Client, m: Msg): void {
    if (m.op !== 'hello' || typeof m.token !== 'string' || !sameSecret(m.token, this.o.token) || typeof m.sessionId !== 'string' || !m.sessionId) {
      send(c.sock, { id: m.id, ok: false, error: 'unauthorized' });
      c.sock.destroy();
      return;
    }
    c.authed = true;
    c.sessionId = m.sessionId.slice(0, 80);
    c.label = typeof m.label === 'string' ? m.label.slice(0, 120) : c.label;
    this.o.log(`session joined: ${c.label}`);
    // The same session reconnecting: it keeps its windows and domain.
    const back = this.dropping.get(c.sessionId);
    if (back) {
      clearTimeout(back.timer);
      this.dropping.delete(c.sessionId);
      this.adopt(c, back.client);
    }
    for (const old of this.clients) {
      if (old === c || !old.authed || old.replaced || old.sessionId !== c.sessionId) continue;
      old.replaced = true;
      this.adopt(c, old);
      old.sock.destroy();
    }
    send(c.sock, { id: m.id, ok: true, result: { pid: process.pid, extConnected: !!this.o.bridge?.connected } });
  }

  private async onMessage(c: Client, m: Msg): Promise<void> {
    const id = m.id;
    const reply = (result: unknown) => send(c.sock, { id, ok: true, result });
    const fail = (e: unknown) => send(c.sock, { id, ok: false, error: (e as Error).message ?? String(e) });
    if (!c.authed) return this.hello(c, m);
    try {
      switch (m.op) {
        case 'label':
          c.label = String(m.label ?? c.label).slice(0, 120);
          return reply(true);
        case 'desktop.init': {
          const h = await this.getHost();
          return reply({ platform: h.platform, methods: OPTIONAL_METHODS.filter((k) => typeof h[k] === 'function') });
        }
        case 'lease': {
          const wid = String(m.windowId);
          const holder = this.leases.get(wid);
          if (holder && holder !== c) throw new Error(`IN_USE: another agent session (${holder.label}) is using this window.`);
          this.leases.set(wid, c);
          c.leases.add(wid);
          return reply(true);
        }
        case 'unlease': {
          const wid = String(m.windowId);
          if (this.leases.get(wid) === c) await this.give(c, wid);
          return reply(true);
        }
        case 'call':
          return reply(await this.call(c, String(m.method), Array.isArray(m.args) ? m.args : []));
        case 'ext.state':
          return reply({ connected: !!this.o.bridge?.connected });
        case 'ext':
          return reply(await this.ext(c, String(m.method), m.params, Number(m.timeoutMs) || undefined));
        default:
          throw new Error(`unknown op ${String(m.op)}`);
      }
    } catch (e) {
      fail(e);
    }
  }

  private ext(c: Client, method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const b = this.o.bridge;
    if (!b) throw new Error('This Sidelane service has no browser bridge.');
    if (SERVICE_ONLY_EXT_METHODS.has(method)) throw new Error(`method not allowed: ${method}`);
    if (!b.connected) {
      throw new Error(
        b.listenError
          ? `The Sidelane browser extension cannot connect: the service could not listen on its port (${b.listenError}). ` +
              'Another program (or an older Sidelane) holds it; it is retried every few seconds.'
          : 'Sidelane extension is not connected',
      );
    }
    return b.request(method, scopeParams(params, c.sessionId, c.label), timeoutMs);
  }

  private async call(c: Client, method: string, args: unknown[]): Promise<unknown> {
    if (!WINDOW_METHODS.has(method) && !FREE_METHODS.has(method)) throw new Error(`method not allowed: ${method}`);
    if (WINDOW_METHODS.has(method) && this.leases.get(String(args[0])) !== c) {
      const holder = this.leases.get(String(args[0]));
      throw new Error(holder ? `IN_USE: another agent session (${holder.label}) is using this window.` : 'NOT_LEASED: bind the window first.');
    }
    const host = await this.getHost();
    // SAFETY: `method` was checked against WINDOW_METHODS / FREE_METHODS above, which only name async
    // NativeHost methods; the typeof check below rejects optional methods this host does not implement.
    const fn = (host as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method];
    if (typeof fn !== 'function') throw new Error(`${method} is not supported on ${host.platform}`);
    if (method === 'activity') args = [(args[0] as string[]).filter((w) => this.leases.get(String(w)) === c)];
    try {
      const result = await fn.apply(host, args);
      if (method === 'windows') {
        return (result as WindowInfo[]).map((w) => {
          const holder = this.leases.get(w.id);
          return holder && holder !== c ? { ...w, heldBy: holder.label } : w;
        });
      }
      return result;
    } catch (e) {
      if (/exited|did not start/.test((e as Error).message)) {
        this.o.log(`helper died (${(e as Error).message}); it will be restarted on the next call`);
        this.host = null;
      }
      throw e;
    }
  }

  /** Give a window back: restore its previous state (ghost mode), free the lease. */
  private async give(c: Client, wid: string): Promise<void> {
    c.leases.delete(wid);
    if (this.leases.get(wid) === c) this.leases.delete(wid);
    const h = await this.host?.catch(() => null);
    await h?.release?.(wid).catch(() => {});
  }

  /** Move a previous connection's window leases to the new connection of the same session. */
  private adopt(c: Client, old: Client): void {
    for (const wid of old.leases) {
      c.leases.add(wid);
      this.leases.set(wid, c);
    }
    old.leases.clear();
  }

  private async drop(c: Client): Promise<void> {
    if (!this.clients.delete(c)) return;
    if (c.authed && !c.replaced) {
      // Not at once: a short interruption must not cost the session its windows. Its leases stay held
      // (other sessions still see the windows as in use) until the grace period ends.
      const timer = setTimeout(() => {
        this.dropping.delete(c.sessionId);
        void this.cleanup(c).finally(() => this.armIdle());
      }, this.o.graceMs ?? 10_000);
      this.dropping.set(c.sessionId, { client: c, timer });
    }
    this.armIdle();
  }

  /** The session is gone for good: give its windows back and release its browser domain. */
  private async cleanup(c: Client): Promise<void> {
    for (const wid of [...c.leases]) await this.give(c, wid);
    const b = this.o.bridge;
    if (b?.connected) await b.request('domain.release', scopeParams({}, c.sessionId, c.label)).catch(() => {});
    this.o.log(`session left: ${c.label}`);
  }

  private armIdle(): void {
    if (this.clients.size > 0 || this.dropping.size > 0 || this.idleTimer) return;
    this.idleTimer = setTimeout(() => void this.stop(), this.o.idleExitMs ?? 60_000);
  }

  private disarmIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  async stop(): Promise<void> {
    this.disarmIdle();
    if (this.retainTimer) clearTimeout(this.retainTimer);
    for (const c of [...this.clients]) c.sock.destroy();
    for (const [id, d] of [...this.dropping]) {
      clearTimeout(d.timer);
      this.dropping.delete(id);
      await this.cleanup(d.client).catch(() => {});
    }
    const h = await this.host?.catch(() => null);
    h?.close(); // the helper restores every window it still keeps invisible when its stdin closes
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.o.onExit?.();
  }
}

/** @deprecated old name */
export const DesktopService = SidelaneService;

// ===================================================================== client

export interface ClientOptions {
  address: string;
  token: string;
  /** Identifies this agent session (its browser domain, its window leases); stable across reconnects. */
  sessionId: string;
  /** Shown to the user and to other sessions. */
  label: string;
  /** Start the service (detached) when nobody serves the address yet. */
  spawn: () => Promise<void>;
  connectTimeoutMs?: number;
}

/**
 * Connection of one agent session to the shared service. Reconnects by itself (starting the service
 * again if needed) for as long as it is not closed; emits 'connected' after every successful hello,
 * 'disconnected', and 'push' for messages from the service.
 */
export class ServiceClient extends EventEmitter {
  private sock: Socket | null = null;
  private connecting: Promise<void> | null = null;
  private seq = 0;
  private closed = false;
  private lastSpawn = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  /** The service accepted our hello: only then may other requests be sent. */
  private ready = false;
  private readonly waiters = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  extConnected = false;

  constructor(private readonly o: ClientOptions) {
    super();
  }

  get sessionId(): string {
    return this.o.sessionId;
  }

  get connected(): boolean {
    return this.ready && !!this.sock && !this.sock.destroyed;
  }

  setLabel(label: string): void {
    this.o.label = label;
    if (this.connected) void this.request({ op: 'label', label }).catch(() => {});
  }

  private open(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const s = connect(this.o.address);
      s.once('connect', () => {
        s.off('error', reject);
        resolve(s);
      });
      s.once('error', reject);
    });
  }

  private async dial(): Promise<Socket> {
    try {
      return await this.open();
    } catch {
      if (Date.now() - this.lastSpawn > 10_000) {
        this.lastSpawn = Date.now();
        await this.o.spawn();
      }
    }
    const deadline = Date.now() + (this.o.connectTimeoutMs ?? 20_000);
    for (;;) {
      try {
        return await this.open();
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`the Sidelane service did not start (${(e as Error).message}); see ~/.sidelane/service.log`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  /** Connect (and say hello) unless connected. */
  ensure(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('closed'));
    if (this.connecting) return this.connecting;
    if (this.connected) return Promise.resolve();
    const attempt = (async () => {
      const s = await this.dial();
      this.ready = false;
      this.sock = s;
      lines(s, (m) => this.onMsg(m));
      s.on('error', () => {});
      s.on('close', () => this.onClose(s));
      const hello = (await this.request({ op: 'hello', token: this.o.token, sessionId: this.o.sessionId, label: this.o.label }, 30_000)) as {
        extConnected: boolean;
      };
      this.extConnected = Boolean(hello.extConnected);
      this.ready = true;
      this.emit('connected');
    })();
    this.connecting = attempt.finally(() => (this.connecting = null));
    // A failed first attempt (service still starting, port busy...) is retried in the background, so the
    // session shows up in the browser without waiting for its first tool call.
    this.connecting.catch(() => {
      if (!this.closed) this.scheduleReconnect(1_000);
    });
    return this.connecting;
  }

  private onMsg(m: Msg): void {
    if (typeof m.push === 'string') {
      if (m.push === 'ext.connected') this.extConnected = true;
      if (m.push === 'ext.disconnected') this.extConnected = false;
      this.emit('push', m);
      return;
    }
    const w = typeof m.id === 'number' ? this.waiters.get(m.id) : undefined;
    if (!w) return;
    this.waiters.delete(m.id as number);
    if (m.ok) w.resolve(m.result);
    else w.reject(new Error(String(m.error ?? 'service error')));
  }

  private onClose(s: Socket): void {
    if (this.sock !== s) return;
    this.sock = null;
    this.ready = false;
    for (const w of this.waiters.values()) w.reject(new Error('the Sidelane service went away; retry'));
    this.waiters.clear();
    this.emit('disconnected');
    if (!this.closed) this.scheduleReconnect(500);
  }

  private scheduleReconnect(ms: number): void {
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.ensure().catch(() => this.scheduleReconnect(Math.min(ms * 2, 5_000)));
    }, ms);
    this.retryTimer.unref?.();
  }

  request(m: Msg, timeoutMs = 60_000): Promise<unknown> {
    const s = this.sock;
    if (!s || s.destroyed || (!this.ready && m.op !== 'hello')) return Promise.reject(new Error('not connected to the Sidelane service'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`the Sidelane service timed out (${String(m.op === 'call' || m.op === 'ext' ? m.method : m.op)})`));
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      send(s, { ...m, id });
    });
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.sock?.end();
    this.sock = null;
  }
}

/**
 * The browser bridge as seen by one agent session: requests go through the service (which names this
 * session's domain on them), and only this domain's events arrive.
 */
export class RemoteBridge extends EventEmitter implements BridgeLike {
  constructor(private readonly client: ServiceClient) {
    super();
    client.on('push', (m: Msg) => {
      if (m.push === 'ext') this.emit('event', m.name, m.data);
      else if (m.push === 'ext.connected') this.emit('connected');
      else if (m.push === 'ext.disconnected') this.emit('disconnected');
    });
    client.on('connected', () => {
      if (client.extConnected) this.emit('connected');
    });
    client.on('disconnected', () => this.emit('disconnected'));
  }

  get connected(): boolean {
    return this.client.connected && this.client.extConnected;
  }

  async waitForConnection(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    await Promise.race([this.client.ensure().catch(() => {}), new Promise((r) => setTimeout(r, timeoutMs))]);
    if (this.connected) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off('connected', on);
        resolve(this.connected);
      }, left);
      const on = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.once('connected', on);
    });
  }

  async request<T = unknown>(method: string, params?: unknown, timeoutMs = 15_000): Promise<T> {
    await this.client.ensure();
    return (await this.client.request({ op: 'ext', method, params: params ?? {}, timeoutMs }, timeoutMs + 5_000)) as T;
  }
}

/**
 * NativeHost proxy to the shared service. Holds this session's leases; when the connection comes back
 * (or the service restarted), they are re-acquired, or reported as lost if another session took the window.
 */
export class RemoteHost implements NativeHost {
  platform = 'remote';
  private readonly held = new Map<string, string>(); // windowId -> title
  private readonly lost = new Set<string>();

  diagnose?: () => Promise<string | null>;
  ensureRenderable?: (windowId: string) => Promise<Renderable>;
  release?: (windowId: string) => Promise<void>;
  activity?: (windowIds: string[]) => Promise<ActivityReport>;
  askConsent?: (req: ConsentRequest) => Promise<ConsentDecision>;
  scroll?: (windowId: string, op: ScrollOp) => Promise<{ guard: Guard; detail?: ScrollDetail }>;

  private constructor(private readonly client: ServiceClient) {
    client.on('connected', () => void this.reLease());
  }

  static async create(client: ServiceClient): Promise<RemoteHost> {
    const r = new RemoteHost(client);
    await client.ensure();
    const init = (await client.request({ op: 'desktop.init' }, 120_000)) as { platform: string; methods: string[] };
    r.platform = init.platform;
    r.wire(new Set(init.methods));
    return r;
  }

  /** @deprecated use ServiceClient + RemoteHost.create */
  static async connect(o: ClientOptions): Promise<RemoteHost> {
    return RemoteHost.create(new ServiceClient(o));
  }

  private async reLease(): Promise<void> {
    for (const [wid, title] of this.held) {
      await this.client.request({ op: 'lease', windowId: wid, title }).catch(() => {
        this.held.delete(wid);
        this.lost.add(wid);
      });
    }
  }

  private wire(m: Set<string>): void {
    this.diagnose = m.has('diagnose') ? () => this.call('diagnose', []) : undefined;
    this.ensureRenderable = m.has('ensureRenderable') ? (w) => this.call('ensureRenderable', [w]) : undefined;
    this.release = m.has('release') ? (w) => this.call('release', [w]) : undefined;
    this.activity = m.has('activity') ? (ws) => this.call('activity', [ws]) : undefined;
    this.askConsent = m.has('askConsent') ? (req) => this.call('askConsent', [req], req.timeoutMs + 30_000) : undefined;
    this.scroll = m.has('scroll') ? (w, op) => this.call('scroll', [w, op], 60_000) : undefined;
  }

  private async call<T>(method: string, args: unknown[], timeoutMs = 60_000): Promise<T> {
    if (WINDOW_METHODS.has(method) && this.lost.has(String(args[0]))) {
      throw new Error('This window was taken by another agent session while the Sidelane service restarted. Bind it again.');
    }
    await this.client.ensure();
    return (await this.client.request({ op: 'call', method, args }, timeoutMs)) as T;
  }

  async lease(windowId: string, title: string): Promise<void> {
    await this.client.ensure();
    await this.client.request({ op: 'lease', windowId, title });
    this.held.set(windowId, title);
    this.lost.delete(windowId);
  }

  async unlease(windowId: string): Promise<void> {
    this.held.delete(windowId);
    this.lost.delete(windowId);
    if (this.client.connected) await this.client.request({ op: 'unlease', windowId }).catch(() => {});
  }

  windows(query?: string) {
    return this.call<WindowInfo[]>('windows', [query]);
  }
  focusState() {
    return this.call<Awaited<ReturnType<NativeHost['focusState']>>>('focusState', []);
  }
  coverage(windowId: string) {
    return this.call<Awaited<ReturnType<NativeHost['coverage']>>>('coverage', [windowId]);
  }
  snapshot(windowId: string, maxNodes: number) {
    return this.call<Awaited<ReturnType<NativeHost['snapshot']>>>('snapshot', [windowId, maxNodes], 60_000);
  }
  click(...a: Parameters<NativeHost['click']>) {
    return this.call<Awaited<ReturnType<NativeHost['click']>>>('click', a);
  }
  setValue(...a: Parameters<NativeHost['setValue']>) {
    return this.call<Awaited<ReturnType<NativeHost['setValue']>>>('setValue', a);
  }
  readValue(windowId: string, ref: string) {
    return this.call<string>('readValue', [windowId, ref]);
  }
  screenshot(windowId: string) {
    return this.call<{ png: string; mimeType?: string }>('screenshot', [windowId]);
  }
  /** The connection belongs to the session (the browser uses it too): closing is the session's job. */
  close(): void {}
}
