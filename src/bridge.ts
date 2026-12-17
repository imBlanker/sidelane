import { EventEmitter } from 'node:events';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { PROTOCOL_VERSION, WS_PATH, type ExtToServer, type ServerToExt } from './protocol.js';

export interface BridgeOptions {
  host?: string;
  /** 0 = pick a free port (tests). */
  port: number;
  token: string;
  /** If non-empty, only these extension IDs may connect. */
  extensionIds?: string[];
  serverVersion?: string;
  helloTimeoutMs?: number;
  log?: (msg: string) => void;
}

export interface ClientInfo {
  origin: string;
  extVersion?: string;
  userAgent?: string;
  connectedAt: number;
}

/** What the browser session needs from a bridge (lets tests use a fake). */
export interface BridgeLike {
  readonly connected: boolean;
  waitForConnection(timeoutMs: number): Promise<boolean>;
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  on(event: 'event', listener: (name: string, data: unknown) => void): this;
  on(event: 'connected' | 'disconnected', listener: () => void): this;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const EXTENSION_ORIGIN = /^(chrome-extension|extension):\/\/([a-z0-9]+)\/?$/i;

export class BridgeError extends Error {}

/**
 * WebSocket server on 127.0.0.1 that the Sidelane extension connects to.
 * Authentication: the Origin header must be a browser extension (web pages
 * cannot forge it) AND the first message must carry the pairing token.
 */
export class Bridge extends EventEmitter implements BridgeLike {
  private wss?: WebSocketServer;
  private client?: WebSocket;
  private pending = new Map<string, Pending>();
  private readonly opts: Required<Omit<BridgeOptions, 'log'>> & { log: (m: string) => void };
  clientInfo?: ClientInfo;
  listenError?: string;
  private lastOldExtLog = 0;

  constructor(opts: BridgeOptions) {
    super();
    this.opts = {
      host: '127.0.0.1',
      extensionIds: [],
      serverVersion: '0.0.0',
      helloTimeoutMs: 5000,
      log: () => {},
      ...opts,
    };
  }

  get connected(): boolean {
    return !!this.client && this.client.readyState === WebSocket.OPEN;
  }

  get port(): number {
    const addr = this.wss?.address() as AddressInfo | null | undefined;
    return addr?.port ?? this.opts.port;
  }

  async start(): Promise<void> {
    const wss = new WebSocketServer({
      host: this.opts.host,
      port: this.opts.port,
      path: WS_PATH,
      maxPayload: 64 * 1024 * 1024,
      verifyClient: (info: { origin?: string }) => this.originAllowed(info.origin),
    });
    this.wss = wss;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        wss.off('listening', onListening);
        this.listenError = err.message;
        reject(err);
      };
      const onListening = () => {
        wss.off('error', onError);
        resolve();
      };
      wss.once('error', onError);
      wss.once('listening', onListening);
    });
    wss.on('connection', (ws, req) => this.onConnection(ws, req.headers.origin ?? ''));
    this.opts.log(`bridge listening on ws://${this.opts.host}:${this.port}${WS_PATH}`);
  }

  async stop(): Promise<void> {
    this.failAll(new BridgeError('Bridge stopped'));
    this.client?.close(1001, 'server stopping');
    this.client = undefined;
    const wss = this.wss;
    this.wss = undefined;
    if (wss) {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  }

  originAllowed(origin: string | undefined): boolean {
    const m = EXTENSION_ORIGIN.exec(origin ?? '');
    if (!m) return false;
    const ids = this.opts.extensionIds;
    return ids.length === 0 || ids.includes(m[2].toLowerCase());
  }

  private tokenMatches(candidate: unknown): boolean {
    if (typeof candidate !== 'string') return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.opts.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private onConnection(ws: WebSocket, origin: string): void {
    let authed = false;
    const helloTimer = setTimeout(() => {
      if (!authed) ws.close(4000, 'hello timeout');
    }, this.opts.helloTimeoutMs);

    ws.on('message', (raw: RawData) => {
      let msg: ExtToServer;
      try {
        msg = JSON.parse(raw.toString()) as ExtToServer;
      } catch {
        return;
      }
      if (!authed) {
        if (msg.type !== 'hello' || !this.tokenMatches(msg.token)) {
          clearTimeout(helloTimer);
          this.opts.log(`rejected extension connection from ${origin}: bad token`);
          ws.close(4001, 'unauthorized');
          return;
        }
        clearTimeout(helloTimer);
        if ((msg.protocol ?? 1) < PROTOCOL_VERSION) {
          // An old extension would ignore domains and mix several agents' windows: refuse it clearly.
          if (Date.now() - this.lastOldExtLog > 600_000) {
            this.lastOldExtLog = Date.now(); // it retries every few seconds: log it now and then
            this.opts.log(`rejected extension v${msg.extVersion ?? '?'}: protocol ${msg.protocol ?? 1} < ${PROTOCOL_VERSION}; reload it`);
          }
          ws.close(4003, 'extension too old: reload it in chrome://extensions');
          return;
        }
        authed = true;
        if (this.client && this.client !== ws) {
          // Newest connection wins (e.g. the extension service worker restarted).
          this.client.close(4002, 'replaced by a newer connection');
        }
        this.client = ws;
        this.clientInfo = { origin, extVersion: msg.extVersion, userAgent: msg.userAgent, connectedAt: Date.now() };
        this.send(ws, { type: 'welcome', protocol: PROTOCOL_VERSION, serverVersion: this.opts.serverVersion });
        this.opts.log(`extension connected (${origin}, v${msg.extVersion ?? '?'})`);
        this.emit('connected');
        return;
      }
      this.onMessage(ws, msg);
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (this.client === ws) {
        this.client = undefined;
        this.clientInfo = undefined;
        this.failAll(new BridgeError('Extension disconnected'));
        this.opts.log('extension disconnected');
        this.emit('disconnected');
      }
    });
    ws.on('error', () => {
      /* close follows */
    });
  }

  private onMessage(ws: WebSocket, msg: ExtToServer): void {
    switch (msg.type) {
      case 'ping':
        this.send(ws, { type: 'pong' });
        return;
      case 'res': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new BridgeError(msg.error));
        return;
      }
      case 'evt':
        this.emit('event', msg.event, msg.data);
        return;
      default:
        return;
    }
  }

  private send(ws: WebSocket, msg: ServerToExt): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  waitForConnection(timeoutMs: number): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off('connected', onConnected);
        resolve(false);
      }, timeoutMs);
      const onConnected = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.once('connected', onConnected);
    });
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 15_000): Promise<T> {
    const ws = this.client;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new BridgeError('Sidelane extension is not connected'));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(`Timed out after ${timeoutMs} ms waiting for the extension (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, method });
      this.send(ws, { type: 'req', id, method, params });
    });
  }
}
