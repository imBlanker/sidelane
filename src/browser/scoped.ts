import { EventEmitter } from 'node:events';
import type { BridgeLike } from '../bridge.js';

/**
 * Domain scoping (protocol 2): one extension serves several agent sessions. Each session is a control
 * domain in the extension (its own agent window, popups, takeover state, confirmations). The domain id
 * is put on every request by whoever owns the extension connection (the shared service), so an agent
 * can never address another session's domain; events are delivered only to their domain.
 */

/** Events about the whole extension, delivered to every session. */
const GLOBAL_EVENTS = new Set(['user.revoked']);

export function scopeParams(params: unknown, domain: string, label: string): Record<string, unknown> {
  const p = params && typeof params === 'object' && !Array.isArray(params) ? { ...(params as Record<string, unknown>) } : {};
  p.domain = domain; // overrides anything the caller put there
  p.label = label;
  return p;
}

/** Whether an extension event belongs to this domain. */
export function eventFor(name: string, data: unknown, domain: string): boolean {
  if (GLOBAL_EVENTS.has(name)) return true;
  const d = data && typeof data === 'object' ? (data as { domain?: unknown }).domain : undefined;
  return d === domain;
}

/** A BridgeLike for one domain on top of a shared bridge (in-process: tests, and the service's view). */
export class ScopedBridge extends EventEmitter implements BridgeLike {
  constructor(
    private readonly bridge: BridgeLike,
    readonly domain: string,
    readonly label: string,
  ) {
    super();
    bridge.on('event', (name, data) => {
      if (eventFor(name, data, domain)) this.emit('event', name, data);
    });
    bridge.on('connected', () => this.emit('connected'));
    bridge.on('disconnected', () => this.emit('disconnected'));
  }

  get connected(): boolean {
    return this.bridge.connected;
  }

  waitForConnection(timeoutMs: number): Promise<boolean> {
    return this.bridge.waitForConnection(timeoutMs);
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    return this.bridge.request<T>(method, scopeParams(params, this.domain, this.label), timeoutMs);
  }

  /** The session ended: its window stops being agent-controllable (kept if it holds pages, else closed). */
  release(): Promise<unknown> {
    return this.request('domain.release', {}).catch(() => {});
  }
}
