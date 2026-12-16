import type { Policy } from '../policy/policy.js';
import { RESERVED_HINT, reservedReason, truncate } from '../policy/sensitive.js';
import { WINDOW_CONTROL_NAMES, type Coverage, type Guard, type NativeHost, type WindowInfo } from './protocol.js';
import { renderNative, type RefTarget } from './render.js';

export interface DesktopOptions {
  /** Max share of the window that may be covered by other windows before actions are refused. */
  maxCoveredPercent?: number;
  /** How long an action waits for the user to leave the bound window. */
  conflictWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class DesktopError extends Error {}

/**
 * Background control of ONE bound native window (e.g. a WeChat mini-program), without taking the
 * user's focus. Platform-neutral: the host (AT-SPI on Linux, MSAA on Windows) does the I/O.
 * Rules enforced here:
 *  - only the bound window (id + title + pid) is ever touched; window chrome is never exposed
 *  - pause while the user is using that window (it is the active window)
 *  - refuse while the window is minimized or measurably covered (apps then throttle; actions get lost)
 *  - refuse the final submission of a whole form (reserved for the user personally)
 *  - every action reports whether focus was taken; if it ever is, the binding trips and stops
 */
export class DesktopSession {
  private bound: WindowInfo | null = null;
  private refs = new Map<string, RefTarget>();
  private tripped: string | null = null;
  private readonly maxCovered: number;
  private readonly conflictWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly getHost: () => Promise<NativeHost>,
    private readonly policy: Policy,
    opts: DesktopOptions = {},
  ) {
    this.maxCovered = opts.maxCoveredPercent ?? 5;
    this.conflictWaitMs = opts.conflictWaitMs ?? 15_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  private host(): Promise<NativeHost> {
    return this.getHost();
  }

  async listWindows(query?: string): Promise<string> {
    const host = await this.host();
    const wins = await host.windows(query);
    const hint = host.diagnose ? await host.diagnose().catch(() => null) : null;
    if (!wins.length) {
      const none = query ? `No accessible window title contains ${JSON.stringify(query)}.` : 'No accessible windows.';
      return hint ? `${none}\n${hint}` : none;
    }
    const lines = wins.map((w) => `- ${JSON.stringify(w.title)} (${w.app}, id=${w.id}${w.minimized ? ', minimized' : ''})`);
    return [...lines, ...(hint ? [hint] : [])].join('\n');
  }

  /** Bind to exactly one window. Title must match exactly (or uniquely contain the query). */
  async bind(title: string, app?: string): Promise<string> {
    const host = await this.host();
    const wins = (await host.windows(title)).filter((w) => !app || w.app.toLowerCase() === app.toLowerCase());
    const exact = wins.filter((w) => w.title === title);
    const pick = exact.length === 1 ? exact[0] : wins.length === 1 ? wins[0] : null;
    if (!pick) {
      const hint = wins.length === 0 && host.diagnose ? await host.diagnose().catch(() => null) : null;
      throw new DesktopError(
        wins.length === 0
          ? `No window titled ${JSON.stringify(title)}${app ? ` from ${app}` : ''}. Is it open? (desktop_windows lists candidates)${hint ? `\n${hint}` : ''}`
          : `Ambiguous: ${wins.length} windows match. Use the exact title and/or app:\n${wins.map((w) => `- ${JSON.stringify(w.title)} (${w.app})`).join('\n')}`,
      );
    }
    this.bound = pick;
    this.refs.clear();
    this.tripped = null;
    const cov = await host.coverage(pick.id);
    return [
      `Bound to ${JSON.stringify(pick.title)} (${pick.app}, id=${pick.id}). Only this window will be touched.`,
      this.visibilityNote(cov) ?? this.visibleText(cov),
    ].join('\n');
  }

  unbind(): string {
    const was = this.bound;
    this.bound = null;
    this.refs.clear();
    return was ? `Released ${JSON.stringify(was.title)}.` : 'Nothing was bound.';
  }

  private requireBound(): WindowInfo {
    if (this.tripped) throw new DesktopError(`Stopped for safety: ${this.tripped} Re-bind with desktop_bind after telling the user.`);
    if (!this.bound) throw new DesktopError('No window bound. Call desktop_bind first.');
    return this.bound;
  }

  /**
   * The bound window must still be the same window (same id and process). Ids are never reused while a
   * window lives (HWND / AT-SPI object path), so a closed-and-reopened window requires a new bind.
   * Titles may change (e.g. a page title); that is reported, not refused.
   */
  private async verifyIdentity(w: WindowInfo): Promise<string | null> {
    const now = (await (await this.host()).windows()).find((x) => x.id === w.id && x.pid === w.pid);
    if (!now) {
      this.bound = null;
      throw new DesktopError(`The bound window ${JSON.stringify(w.title)} is gone. Bind again.`);
    }
    if (now.title !== w.title) {
      const note = `(Window title changed: ${JSON.stringify(w.title)} → ${JSON.stringify(now.title)}.)`;
      this.bound = now;
      return note;
    }
    return null;
  }

  private visibleText(c: Coverage): string {
    return c.coveredPercent === null
      ? 'The window is not minimized. (This platform cannot measure overlap: keep the window visible; it needs no focus.)'
      : 'The window is visible: background actions will work without taking focus.';
  }

  private visibilityNote(c: Coverage): string | null {
    if (c.minimized) return 'The window is minimized. Ask the user to restore it (it does not need focus).';
    if (c.coveredPercent !== null && c.coveredPercent > this.maxCovered) {
      return (
        `The window is ${c.coveredPercent}% covered by other windows (${c.coveredBy.slice(0, 3).join(', ')}). ` +
        'Covered windows are throttled and background actions get delayed or lost. Ask the user to place it where ' +
        'it is visible; it does NOT need focus.'
      );
    }
    return null;
  }

  /** Pause while the user is using the bound window; refuse while it is hidden. */
  private async preflight(w: WindowInfo): Promise<string[]> {
    const host = await this.host();
    const notes: string[] = [];
    const deadline = this.now() + this.conflictWaitMs;
    for (;;) {
      const f = await host.focusState();
      if (f.activeWindowId !== w.id) break;
      if (this.now() >= deadline) {
        throw new DesktopError(
          `Paused: the user is using ${JSON.stringify(w.title)} right now (it is the active window). Nothing was done; try later.`,
        );
      }
      if (!notes.length) notes.push('Waited for the user to leave the window.');
      await this.sleep(1000);
    }
    const hidden = this.visibilityNote(await host.coverage(w.id));
    if (hidden) throw new DesktopError(`Not done: ${hidden}`);
    return notes;
  }

  private target(ref: string): RefTarget {
    const t = this.refs.get(ref.trim());
    if (!t) throw new DesktopError(`Unknown ref ${JSON.stringify(ref)}. Take a desktop_snapshot first (refs change with every snapshot).`);
    return t;
  }

  private checkGuard(g: Guard): string {
    if (g.targetActivated) {
      this.tripped =
        `the action activated the window and took the user's focus (${g.restored ? 'focus was restored' : 'focus could NOT be restored'}` +
        `${g.detail ? `; ${g.detail}` : ''}).`;
      throw new DesktopError(`Stopped: ${this.tripped} Tell the user.`);
    }
    return 'Focus untouched (verified).';
  }

  async snapshot(opts: { query?: string; offset?: number; maxChars?: number } = {}): Promise<string> {
    const w = this.requireBound();
    const renamed = await this.verifyIdentity(w);
    const host = await this.host();
    const snap = await host.snapshot(w.id, 4000);
    const r = renderNative(snap.nodes, opts);
    this.refs = r.refs;
    const hidden = this.visibilityNote(await host.coverage(w.id));
    return [`Window: ${JSON.stringify(snap.title)}`, ...(renamed ? [renamed] : []), ...(hidden ? [`!! ${hidden}`] : []), '', r.text].join('\n');
  }

  async click(ref: string, opts: { reason?: string } = {}): Promise<string> {
    const w = this.requireBound();
    const t = this.target(ref);
    if (WINDOW_CONTROL_NAMES.test(t.name.trim()) && t.role === 'button') {
      throw new DesktopError('Refused: window controls (close/minimize/maximize) are never operated by the agent.');
    }
    if (t.editable) throw new DesktopError(`${ref} is a text field: use desktop_type to fill it (tapping it would only focus it).`);
    const reserved = reservedReason(this.policy.reserved, [t.label, t.name]);
    if (reserved) throw new DesktopError(`Refused: ${reserved}. ${RESERVED_HINT}`);
    await this.verifyIdentity(w);
    const notes = await this.preflight(w);
    const r = await (await this.host()).click(w.id, t.path, { role: t.role, name: t.name }).catch(stale);
    const ok = this.checkGuard(r.guard);
    await this.sleep(600); // let the app react before the agent looks again
    return [...notes, `Tapped ${truncate(t.label || ref, 60)}${opts.reason ? ` (${opts.reason})` : ''}. ${ok}`, 'Take a new desktop_snapshot to see the result.'].join('\n');
  }

  async type(ref: string, text: string): Promise<string> {
    const w = this.requireBound();
    const t = this.target(ref);
    if (!t.editable) throw new DesktopError(`${ref} is not a text field.`);
    if (t.readonly) throw new DesktopError(`${ref} is read-only (a picker field): tap the 选择 / picker next to it instead.`);
    if (t.protectedText) throw new DesktopError(`${ref} is a password field: ask the user to enter it.`);
    await this.verifyIdentity(w);
    const notes = await this.preflight(w);
    const host = await this.host();
    const r = await host.setValue(w.id, t.path, text, { role: t.role }).catch(stale);
    const ok = this.checkGuard(r.guard);
    await this.sleep(500);
    const readBack = await host.readValue(w.id, t.path).catch(() => '');
    const verified =
      readBack === text
        ? 'The field now reads back the new value.'
        : 'The accessibility layer has not reported the new value yet; check with desktop_screenshot or a new snapshot before saving.';
    return [...notes, `Typed into ${truncate(t.label || ref, 60)}. ${ok}`, verified].join('\n');
  }

  async screenshot(): Promise<{ png: string; note: string | null }> {
    const w = this.requireBound();
    const host = await this.host();
    const cov = await host.coverage(w.id);
    const shot = await host.screenshot(w.id);
    const hidden = this.visibilityNote(cov);
    return { png: shot.png, note: hidden ? `This image may be STALE: ${hidden}` : null };
  }

  async status(): Promise<string> {
    if (!this.bound) return 'Desktop: no window bound.';
    const cov = await (await this.host()).coverage(this.bound.id).catch(() => null);
    return [
      `Desktop: bound to ${JSON.stringify(this.bound.title)} (${this.bound.app}).`,
      this.tripped ? `STOPPED: ${this.tripped}` : '',
      cov ? this.visibilityNote(cov) ?? 'Window visible.' : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
}

function stale(e: Error): never {
  if (/STALE/.test(e.message)) throw new DesktopError('The window changed since the last snapshot. Take a new desktop_snapshot.');
  throw e;
}
