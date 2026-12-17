import { createHash, timingSafeEqual } from 'node:crypto';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type {
  ActivityReport,
  ConsentDecision,
  ConsentRequest,
  NativeHost,
  Renderable,
  WindowInfo,
} from './protocol.js';

/**
 * The shared desktop service: ONE process per user and desktop session owns the native helper, and every
 * agent session (MCP server) talks to it. This is what makes several agents on one desktop safe:
 *  - window leases: a window is used by one agent session at a time (others see it as in use);
 *  - one helper: ghost mode, previews and the user-activity monitor have one owner, so one session can
 *    never mistake another's invisible window for its "normal" state, or restore it under its feet;
 *  - a session that disconnects (exits, crashes, is killed) has its windows given back at once;
 *  - helper calls are naturally serialized (one helper), so actions of different agents never interleave.
 * The service exits by itself shortly after the last session left; the helper then restores everything.
 */

const WINDOW_METHODS = new Set(['coverage', 'snapshot', 'click', 'setValue', 'readValue', 'screenshot', 'ensureRenderable', 'release']);
const FREE_METHODS = new Set(['windows', 'focusState', 'diagnose', 'askConsent', 'activity']);
const OPTIONAL_METHODS = ['diagnose', 'ensureRenderable', 'release', 'activity', 'askConsent'] as const;

/** Address of the service for this user, Sidelane home, version and desktop session. */
export function serviceAddress(home: string, version: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = createHash('sha256')
    .update([userInfo().username, home, version, env.DBUS_SESSION_BUS_ADDRESS ?? '', env.WAYLAND_DISPLAY ?? '', env.DISPLAY ?? ''].join('|'))
    .digest('hex')
    .slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\sidelane-desktop-${key}`;
  if (process.platform === 'linux') return `\0sidelane-desktop-${key}`; // abstract socket: no stale files
  return join(tmpdir(), `sidelane-desktop-${key}.sock`);
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type Msg = Record<string, unknown> & { id?: number; op?: string };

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
  label: string;
  authed: boolean;
  leases: Set<string>;
}

export interface ServiceOptions {
  address: string;
  token: string;
  createHost: () => Promise<NativeHost>;
  /** Show live previews of windows kept working invisibly. */
  preview: boolean;
  log: (msg: string) => void;
  idleExitMs?: number;
  onExit?: () => void;
}

export class DesktopService {
  private server: Server | null = null;
  private host: Promise<NativeHost> | null = null;
  private readonly clients = new Set<Client>();
  private readonly leases = new Map<string, Client>();
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly o: ServiceOptions) {}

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
    const c: Client = { sock, label: 'agent session', authed: false, leases: new Set() };
    this.clients.add(c);
    this.disarmIdle();
    lines(sock, (m) => void this.onMessage(c, m));
    sock.on('error', () => {});
    sock.on('close', () => void this.drop(c));
  }

  private async onMessage(c: Client, m: Msg): Promise<void> {
    const id = m.id;
    const reply = (result: unknown) => send(c.sock, { id, ok: true, result });
    const fail = (e: unknown) => send(c.sock, { id, ok: false, error: (e as Error).message ?? String(e) });
    try {
      if (!c.authed) {
        if (m.op !== 'hello' || typeof m.token !== 'string' || !sameSecret(m.token, this.o.token)) {
          fail(new Error('unauthorized'));
          c.sock.destroy();
          return;
        }
        c.authed = true;
        c.label = typeof m.label === 'string' ? m.label.slice(0, 120) : c.label;
        const h = await this.getHost();
        reply({ platform: h.platform, methods: OPTIONAL_METHODS.filter((k) => typeof h[k] === 'function'), pid: process.pid });
        return;
      }
      switch (m.op) {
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
        default:
          throw new Error(`unknown op ${String(m.op)}`);
      }
    } catch (e) {
      fail(e);
    }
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

  private async drop(c: Client): Promise<void> {
    if (!this.clients.delete(c)) return;
    for (const wid of [...c.leases]) await this.give(c, wid);
    if (c.authed) this.o.log(`session left: ${c.label}`);
    this.armIdle();
  }

  private armIdle(): void {
    if (this.clients.size > 0 || this.idleTimer) return;
    this.idleTimer = setTimeout(() => void this.stop(), this.o.idleExitMs ?? 60_000);
  }

  private disarmIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  async stop(): Promise<void> {
    this.disarmIdle();
    for (const c of [...this.clients]) c.sock.destroy();
    const h = await this.host?.catch(() => null);
    h?.close(); // the helper restores every window it still keeps invisible when its stdin closes
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.o.onExit?.();
  }
}

// ===================================================================== client

export interface RemoteOptions {
  address: string;
  token: string;
  /** Shown to other sessions when this one holds a window. */
  label: string;
  /** Start the service (detached) when nobody serves the address yet. */
  spawn: () => Promise<void>;
  connectTimeoutMs?: number;
}

/**
 * NativeHost proxy to the shared desktop service. Holds this session's leases; if the service ever
 * restarts, they are re-acquired transparently (or reported as lost if another session took the window).
 */
export class RemoteHost implements NativeHost {
  platform = 'remote';
  private sock: Socket | null = null;
  private connecting: Promise<void> | null = null;
  private seq = 0;
  private readonly waiters = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly held = new Map<string, string>(); // windowId -> title
  private readonly lost = new Set<string>();

  diagnose?: () => Promise<string | null>;
  ensureRenderable?: (windowId: string) => Promise<Renderable>;
  release?: (windowId: string) => Promise<void>;
  activity?: (windowIds: string[]) => Promise<ActivityReport>;
  askConsent?: (req: ConsentRequest) => Promise<ConsentDecision>;

  private constructor(private readonly o: RemoteOptions) {}

  static async connect(o: RemoteOptions): Promise<RemoteHost> {
    const r = new RemoteHost(o);
    await r.ensure();
    return r;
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
      await this.o.spawn();
    }
    const deadline = Date.now() + (this.o.connectTimeoutMs ?? 20_000);
    for (;;) {
      try {
        return await this.open();
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`the Sidelane desktop service did not start (${(e as Error).message}); see ~/.sidelane/desktop-service.log`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  private ensure(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    this.connecting ??= (async () => {
      const s = await this.dial();
      this.sock = s;
      lines(s, (m) => {
        const w = typeof m.id === 'number' ? this.waiters.get(m.id) : undefined;
        if (!w) return;
        this.waiters.delete(m.id as number);
        if (m.ok) w.resolve(m.result);
        else w.reject(new Error(String(m.error ?? 'desktop service error')));
      });
      s.on('error', () => {});
      s.on('close', () => {
        this.sock = null;
        for (const w of this.waiters.values()) w.reject(new Error('the Sidelane desktop service went away; retry'));
        this.waiters.clear();
      });
      const hello = (await this.request({ op: 'hello', token: this.o.token, label: this.o.label }, 120_000)) as {
        platform: string;
        methods: string[];
      };
      this.platform = hello.platform;
      this.wire(new Set(hello.methods));
      for (const [wid, title] of this.held) {
        await this.request({ op: 'lease', windowId: wid, title }).catch(() => {
          this.held.delete(wid);
          this.lost.add(wid);
        });
      }
    })().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private wire(m: Set<string>): void {
    this.diagnose = m.has('diagnose') ? () => this.call('diagnose', []) : undefined;
    this.ensureRenderable = m.has('ensureRenderable') ? (w) => this.call('ensureRenderable', [w]) : undefined;
    this.release = m.has('release') ? (w) => this.call('release', [w]) : undefined;
    this.activity = m.has('activity') ? (ws) => this.call('activity', [ws]) : undefined;
    this.askConsent = m.has('askConsent') ? (req) => this.call('askConsent', [req], req.timeoutMs + 30_000) : undefined;
  }

  private request(m: Msg, timeoutMs = 60_000): Promise<unknown> {
    const s = this.sock;
    if (!s || s.destroyed) return Promise.reject(new Error('not connected to the Sidelane desktop service'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`the Sidelane desktop service timed out (${String(m.op === 'call' ? m.method : m.op)})`));
      }, timeoutMs);
      this.waiters.set(id, {
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      });
      send(s, { ...m, id });
    });
  }

  private async call<T>(method: string, args: unknown[], timeoutMs = 60_000): Promise<T> {
    if (WINDOW_METHODS.has(method) && this.lost.has(String(args[0]))) {
      throw new Error('This window was taken by another agent session while the desktop service restarted. Bind it again.');
    }
    await this.ensure();
    return (await this.request({ op: 'call', method, args }, timeoutMs)) as T;
  }

  async lease(windowId: string, title: string): Promise<void> {
    await this.ensure();
    await this.request({ op: 'lease', windowId, title });
    this.held.set(windowId, title);
    this.lost.delete(windowId);
  }

  async unlease(windowId: string): Promise<void> {
    this.held.delete(windowId);
    this.lost.delete(windowId);
    if (this.sock && !this.sock.destroyed) await this.request({ op: 'unlease', windowId }).catch(() => {});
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
  close(): void {
    this.sock?.end();
    this.sock = null;
  }
}
