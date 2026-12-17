import type { Policy } from '../policy/policy.js';
import { RESERVED_HINT, reservedReason, truncate } from '../policy/sensitive.js';
import { WINDOW_CONTROL_NAMES, type Guard, type NativeHost, type Renderable, type WindowInfo } from './protocol.js';
import { renderNative, type RefTarget } from './render.js';

export interface DesktopOptions {
  /** How long an action waits for the user to leave a bound window. */
  conflictWaitMs?: number;
  /** A window kept rendering invisibly is given back its previous state after this much inactivity. */
  releaseAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

export class DesktopError extends Error {}

interface Bound {
  info: WindowInfo;
  /** Short handle shown to the agent: A, B, C ... */
  slot: string;
  releaseTimer?: { cancel(): void };
  ghosted: boolean;
}

interface RefEntry extends RefTarget {
  windowId: string;
}

const SLOTS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Background control of a GROUP of bound native windows (e.g. several WeChat mini-programs), without
 * taking the user's focus, whether the windows are visible, covered by other windows, or minimized.
 * Platform-neutral: the host (AT-SPI on Linux, MSAA on Windows) does the I/O.
 * Rules enforced here:
 *  - only bound windows (id + process) are ever touched; window chrome is never exposed
 *  - hidden windows are kept rendering invisibly while in use (host "ghost mode"), then restored
 *  - pause while the user is using a bound window (it is the active window)
 *  - refuse the final submission of a whole form (reserved for the user personally)
 *  - every action reports whether focus was taken; if it ever is, everything stops
 */
export class DesktopSession {
  private readonly bound = new Map<string, Bound>(); // windowId -> Bound
  private current: string | null = null;
  private refs = new Map<string, RefEntry>();
  private refSeq = 0;
  private tripped: string | null = null;
  private readonly conflictWaitMs: number;
  private readonly releaseAfterMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => { cancel(): void };

  constructor(
    private readonly getHost: () => Promise<NativeHost>,
    private readonly policy: Policy,
    opts: DesktopOptions = {},
  ) {
    this.conflictWaitMs = opts.conflictWaitMs ?? 15_000;
    this.releaseAfterMs = opts.releaseAfterMs ?? 20_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return { cancel: () => clearTimeout(t) };
      });
  }

  private host(): Promise<NativeHost> {
    return this.getHost();
  }

  // ---------------------------------------------------------------- binding (a group of windows)

  async listWindows(query?: string): Promise<string> {
    const host = await this.host();
    const wins = await host.windows(query);
    const hint = host.diagnose ? await host.diagnose().catch(() => null) : null;
    if (!wins.length) {
      const none = query ? `No accessible window title contains ${JSON.stringify(query)}.` : 'No accessible windows.';
      return hint ? `${none}\n${hint}` : none;
    }
    const lines = wins.map((w) => {
      const b = this.bound.get(w.id);
      return `- ${JSON.stringify(w.title)} (${w.app}, id=${w.id}${w.minimized ? ', minimized' : ''})${b ? ` [bound as ${b.slot}]` : ''}`;
    });
    return [...lines, ...(hint ? [hint] : [])].join('\n');
  }

  /**
   * Bind a window. By default it replaces the group; with add=true it joins the group.
   * The title must match exactly, or uniquely contain the query.
   */
  async bind(title: string, app?: string, opts: { add?: boolean } = {}): Promise<string> {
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
    if (!opts.add) await this.unbindAll();
    this.tripped = null;
    let b = this.bound.get(pick.id);
    if (!b) {
      const used = new Set([...this.bound.values()].map((x) => x.slot));
      const slot = [...SLOTS].find((s) => !used.has(s)) ?? `W${this.bound.size + 1}`;
      b = { info: pick, slot, ghosted: false };
      this.bound.set(pick.id, b);
    }
    this.current = pick.id;
    const state = pick.minimized ? 'It is minimized; that is fine.' : '';
    return [
      `Bound ${b.slot} = ${JSON.stringify(pick.title)} (${pick.app}, id=${pick.id}). Only bound windows are ever touched.`,
      `It does not need to be visible or focused: covered or minimized windows are kept working invisibly while you act, then restored. ${state}`.trim(),
      this.groupLine(),
    ].join('\n');
  }

  private groupLine(): string {
    if (this.bound.size <= 1) return '';
    const items = [...this.bound.values()].map((b) => `${b.slot}=${JSON.stringify(b.info.title)}${b.info.id === this.current ? ' (current)' : ''}`);
    return `Group: ${items.join(', ')}. Pick one with desktop_snapshot {window}.`;
  }

  async unbind(window?: string): Promise<string> {
    if (!window) {
      const n = this.bound.size;
      await this.unbindAll();
      return n ? `Released ${n} window(s).` : 'Nothing was bound.';
    }
    const b = this.lookup(window);
    await this.releaseWindow(b);
    this.bound.delete(b.info.id);
    for (const [k, r] of this.refs) if (r.windowId === b.info.id) this.refs.delete(k);
    if (this.current === b.info.id) this.current = this.bound.keys().next().value ?? null;
    return `Released ${b.slot} ${JSON.stringify(b.info.title)}.`;
  }

  private async unbindAll(): Promise<void> {
    for (const b of this.bound.values()) await this.releaseWindow(b);
    this.bound.clear();
    this.refs.clear();
    this.current = null;
  }

  /** Give every window back its previous state (call on shutdown). */
  async close(): Promise<void> {
    await this.unbindAll().catch(() => {});
  }

  /** Find a bound window by slot letter, exact title, title fragment or id. */
  private lookup(window?: string): Bound {
    if (this.tripped) throw new DesktopError(`Stopped for safety: ${this.tripped} Re-bind with desktop_bind after telling the user.`);
    if (this.bound.size === 0) throw new DesktopError('No window bound. Call desktop_bind first.');
    if (!window) {
      const b = this.current ? this.bound.get(this.current) : undefined;
      if (!b) throw new DesktopError('No current window. Pass window (slot letter or title).');
      return b;
    }
    const all = [...this.bound.values()];
    const b =
      all.find((x) => x.slot === window.toUpperCase() || x.info.id === window || x.info.title === window) ??
      (all.filter((x) => x.info.title.includes(window)).length === 1 ? all.find((x) => x.info.title.includes(window)) : undefined);
    if (!b) throw new DesktopError(`${JSON.stringify(window)} is not a bound window. ${this.groupLine() || 'Bound: ' + all.map((x) => x.slot).join(', ')}`);
    return b;
  }

  /**
   * The window must still be the same one (same id and process; ids are never reused while a window
   * lives, so a closed-and-reopened window needs a new bind). Title changes are reported.
   */
  private async verifyIdentity(b: Bound): Promise<string | null> {
    const now = (await (await this.host()).windows()).find((x) => x.id === b.info.id && x.pid === b.info.pid);
    if (!now) {
      this.bound.delete(b.info.id);
      if (this.current === b.info.id) this.current = null;
      throw new DesktopError(`The bound window ${JSON.stringify(b.info.title)} is gone. Bind again.`);
    }
    const renamed = now.title !== b.info.title ? `(Window title changed: ${JSON.stringify(b.info.title)} → ${JSON.stringify(now.title)}.)` : null;
    b.info = now;
    return renamed;
  }

  // ---------------------------------------------------------------- keeping hidden windows working

  /** Keep the window processing while we use it, whatever its visibility; schedule the give-back. */
  private async keepRendering(b: Bound): Promise<string[]> {
    const host = await this.host();
    const notes: string[] = [];
    if (host.ensureRenderable) {
      const r: Renderable = await host.ensureRenderable(b.info.id);
      if (r.userActivatedMeanwhile) notes.push(`The user opened ${b.slot} ${JSON.stringify(b.info.title)} meanwhile; it was made visible for them.`);
      if (r.ghosted && !b.ghosted) {
        notes.push(
          `${b.slot} is ${r.wasMinimized ? 'minimized' : `covered${r.coveredPercent ? ` (${r.coveredPercent}%)` : ''}`}: ` +
            'it is kept working invisibly (the user sees no change) and will be restored when you are done.',
        );
        // Hidden apps (Chromium) need a moment to resume rendering before they react promptly.
        await this.sleep(400);
      }
      b.ghosted = r.ghosted;
    }
    b.releaseTimer?.cancel();
    b.releaseTimer = this.setTimer(() => void this.releaseWindow(b), this.releaseAfterMs);
    return notes;
  }

  private async releaseWindow(b: Bound): Promise<void> {
    b.releaseTimer?.cancel();
    b.releaseTimer = undefined;
    if (!b.ghosted) return;
    b.ghosted = false;
    const host = await this.host().catch(() => null);
    await host?.release?.(b.info.id).catch(() => {});
  }

  /** Pause while the user is using the window. */
  private async waitForUser(b: Bound): Promise<string[]> {
    const host = await this.host();
    const notes: string[] = [];
    const deadline = this.now() + this.conflictWaitMs;
    for (;;) {
      const f = await host.focusState();
      if (f.activeWindowId !== b.info.id) return notes;
      if (this.now() >= deadline) {
        throw new DesktopError(
          `Paused: the user is using ${JSON.stringify(b.info.title)} right now (it is the active window). Nothing was done; try later.`,
        );
      }
      if (!notes.length) notes.push('Waited for the user to leave the window.');
      await this.sleep(1000);
    }
  }

  private target(ref: string): { entry: RefEntry; b: Bound } {
    const entry = this.refs.get(ref.trim());
    if (!entry) throw new DesktopError(`Unknown ref ${JSON.stringify(ref)}. Take a desktop_snapshot first (refs change with every snapshot).`);
    const b = this.bound.get(entry.windowId);
    if (!b) throw new DesktopError(`Ref ${ref} belongs to a window that is no longer bound.`);
    if (this.tripped) throw new DesktopError(`Stopped for safety: ${this.tripped} Re-bind with desktop_bind after telling the user.`);
    return { entry, b };
  }

  private async checkGuard(g: Guard): Promise<string> {
    if (g.targetActivated) {
      this.tripped =
        `an action activated a window and took the user's focus (${g.restored ? 'focus was restored' : 'focus could NOT be restored'}` +
        `${g.detail ? `; ${g.detail}` : ''}).`;
      await this.unbindAll().catch(() => {});
      throw new DesktopError(`Stopped: ${this.tripped} Tell the user.`);
    }
    return 'Focus untouched (verified).';
  }

  // ---------------------------------------------------------------- tools

  async snapshot(opts: { window?: string; query?: string; offset?: number; maxChars?: number } = {}): Promise<string> {
    const b = this.lookup(opts.window);
    const renamed = await this.verifyIdentity(b);
    const notes = await this.keepRendering(b);
    this.current = b.info.id;
    const host = await this.host();
    const snap = await host.snapshot(b.info.id, 4000);
    const r = renderNative(snap.nodes, opts);
    // Refs of this window are replaced; refs of the other windows in the group stay valid.
    for (const [k, e] of this.refs) if (e.windowId === b.info.id) this.refs.delete(k);
    const renumber = new Map<string, string>();
    for (const [k, t] of r.refs) {
      const ref = `w${++this.refSeq}`;
      renumber.set(k, ref);
      this.refs.set(ref, { ...t, windowId: b.info.id });
    }
    const text = r.text.replace(/\[ref=(w\d+)\]/g, (_m, k: string) => `[ref=${renumber.get(k) ?? k}]`);
    const head = [`Window ${b.slot}: ${JSON.stringify(snap.title)}`, ...(renamed ? [renamed] : []), ...notes, this.groupLine()].filter(Boolean);
    return [...head, '', text].join('\n');
  }

  async click(ref: string, opts: { reason?: string } = {}): Promise<string> {
    const { entry: t, b } = this.target(ref);
    if (t.editable) throw new DesktopError(`${ref} is a text field: use desktop_type to fill it (tapping it would only focus it).`);
    if (WINDOW_CONTROL_NAMES.test(t.name.trim()) && t.role === 'button') {
      throw new DesktopError('Refused: window controls (close/minimize/maximize) are never operated by the agent.');
    }
    const reserved = reservedReason(this.policy.reserved, [t.label, t.name]);
    if (reserved) throw new DesktopError(`Refused: ${reserved}. ${RESERVED_HINT}`);
    await this.verifyIdentity(b);
    const wait = await this.waitForUser(b);
    const notes = await this.keepRendering(b);
    const r = await (await this.host()).click(b.info.id, t.path, { role: t.role, name: t.name }).catch(stale);
    const ok = await this.checkGuard(r.guard);
    await this.sleep(600); // let the app react before the agent looks again
    return [...wait, ...notes, `Tapped ${truncate(t.label || ref, 60)} in ${b.slot}${opts.reason ? ` (${opts.reason})` : ''}. ${ok}`, 'Take a new desktop_snapshot to see the result.'].join('\n');
  }

  async type(ref: string, text: string): Promise<string> {
    const { entry: t, b } = this.target(ref);
    if (!t.editable) throw new DesktopError(`${ref} is not a text field.`);
    if (t.readonly) throw new DesktopError(`${ref} is read-only (a picker field): tap the 选择 / picker next to it instead.`);
    if (t.protectedText) throw new DesktopError(`${ref} is a password field: ask the user to enter it.`);
    await this.verifyIdentity(b);
    const wait = await this.waitForUser(b);
    const notes = await this.keepRendering(b);
    const host = await this.host();
    const r = await host.setValue(b.info.id, t.path, text, { role: t.role }).catch(stale);
    const ok = await this.checkGuard(r.guard);
    await this.sleep(500);
    const readBack = await host.readValue(b.info.id, t.path).catch(() => '');
    const verified =
      readBack === text
        ? 'The field now reads back the new value.'
        : 'The accessibility layer has not reported the new value yet; check with desktop_screenshot or a new snapshot before saving.';
    return [...wait, ...notes, `Typed into ${truncate(t.label || ref, 60)} in ${b.slot}. ${ok}`, verified].join('\n');
  }

  async screenshot(window?: string): Promise<{ png: string; note: string | null }> {
    const b = this.lookup(window);
    await this.verifyIdentity(b);
    const notes = await this.keepRendering(b);
    if (b.ghosted) await this.sleep(300); // let a just-resumed window paint a fresh frame
    const shot = await (await this.host()).screenshot(b.info.id);
    return { png: shot.png, note: notes.length ? notes.join('\n') : null };
  }

  async status(): Promise<string> {
    if (this.bound.size === 0) return 'Desktop: no window bound.';
    const lines = [...this.bound.values()].map(
      (b) => `- ${b.slot} ${JSON.stringify(b.info.title)} (${b.info.app})${b.ghosted ? ' — kept working invisibly' : ''}${b.info.id === this.current ? ' (current)' : ''}`,
    );
    return [`Desktop: ${this.bound.size} bound window(s)`, ...lines, ...(this.tripped ? [`STOPPED: ${this.tripped}`] : [])].join('\n');
  }
}

function stale(e: Error): never {
  if (/STALE/.test(e.message)) throw new DesktopError('The window changed since the last snapshot. Take a new desktop_snapshot.');
  throw e;
}
