import type { Policy } from '../policy/policy.js';
import { checkFinalSubmission, truncate } from '../policy/sensitive.js';
import { ConsentStore } from './consent.js';
import { WINDOW_CONTROL_NAMES, type ConsentRequest, type Guard, type NativeHost, type Renderable, type ScrollDetail, type ScrollOp, type WindowInfo } from './protocol.js';
import { renderNative, type RefTarget } from './render.js';

export interface DesktopOptions {
  /** An SSH session asks on its initiating desktop. No persistent grants or local fallback. */
  remotePrompt?: (req: ConsentRequest) => Promise<'allow-once' | 'deny-once' | 'timeout'>;
  idleSwitch?: {
    apps: readonly string[];
    prepare: (source: WindowInfo, terminal: WindowInfo, recheck: () => Promise<void>, signal: AbortSignal) => Promise<void>;
  };
  /** How long an action waits for the user to leave a bound window. */
  conflictWaitMs?: number;
  /** A window kept rendering invisibly is given back its previous state after this much inactivity. */
  releaseAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  /**
   * Per-app consent. mode "ask" (default): before an agent session may operate an app, the user is asked
   * on their desktop (non-activating prompt / notification); "remember" answers go to the store.
   */
  consent?: { mode: 'ask' | 'allow'; timeoutMs: number; store: ConsentStore | null };
}

export class DesktopError extends Error {}

interface Bound {
  info: WindowInfo;
  /** Short handle shown to the agent: A, B, C ... */
  slot: string;
  appId: string;
  releaseTimer?: { cancel(): void };
  ghosted: boolean;
  /** Input before the bind is not reported (the user may have used the app before asking the agent). */
  boundAt: number;
  /** When the agent last read this window (its refs describe the window as it was then). */
  observedAt?: number;
  /** Latest user / other-program input already reported to the agent. */
  seenUserAt?: number;
  seenProgramAt?: number;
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
 *  - the user decides which apps an agent may operate (asked once per session, or remembered); a
 *    revocation applies to the very next action
 *  - a window is used by one agent session at a time (lease from the shared desktop service)
 *  - refs are not trusted once the user (or another program) pressed keys or buttons in the window
 *    after the agent's last snapshot: the agent must look again before acting
 */
export class DesktopSession {
  private readonly bound = new Map<string, Bound>(); // windowId -> Bound
  private current: string | null = null;
  private refs = new Map<string, RefEntry>();
  private readonly writing = new Set<string>();
  private refSeq = 0;
  private tripped: string | null = null;
  private readonly conflictWaitMs: number;
  private readonly releaseAfterMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => { cancel(): void };
  private readonly consent: { mode: 'ask' | 'allow'; timeoutMs: number; store: ConsentStore | null };
  /** Apps the user allowed for this agent session only ("allow" without "remember"). */
  private readonly sessionGrants = new Set<string>();
  private readonly idleSwitch: DesktopOptions['idleSwitch'];
  private readonly closing = new AbortController();
  private readonly remotePrompt: DesktopOptions['remotePrompt'];
  private readonly pendingConsent = new Map<string, Promise<void>>();

  constructor(
    private readonly getHost: () => Promise<NativeHost>,
    private readonly policy: Policy,
    opts: DesktopOptions = {},
  ) {
    this.conflictWaitMs = opts.conflictWaitMs ?? 15_000;
    this.releaseAfterMs = opts.releaseAfterMs ?? 20_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
    this.remotePrompt = opts.remotePrompt;
    this.idleSwitch = opts.remotePrompt ? opts.idleSwitch : undefined;
    this.consent = opts.consent ?? { mode: 'ask', timeoutMs: 120_000, store: null };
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
      const tags = [
        ...(w.minimized ? ['minimized'] : []),
        ...(w.elevated ? ['admin - not operable'] : []),
        ...(w.heldBy ? ['in use by another agent session'] : []),
      ];
      return `- ${JSON.stringify(w.title)} (${w.app}, id=${w.id}${tags.length ? `, ${tags.join(', ')}` : ''})${b ? ` [bound as ${b.slot}]` : ''}`;
    });
    return [...lines, ...(hint ? [hint] : [])].join('\n');
  }

  /**
   * Bind a window. By default it replaces the group; with add=true it joins the group.
   * The title must match exactly, or uniquely contain the query.
   */
  async bind(title: string, app?: string, opts: { add?: boolean; reason?: string; id?: string; prepareBackground?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    const host = await this.host();
    // An id (from desktop_windows) picks one of several windows with the same title (e.g. QQ: all "QQ").
    const all = opts.id ? await host.windows() : await host.windows(title);
    const wins = all.filter((w) => (!app || w.app.toLowerCase() === app.toLowerCase()) && (!opts.id || w.id === opts.id));
    const exact = wins.filter((w) => opts.id || w.title === title);
    const pick = exact.length === 1 ? exact[0] : wins.length === 1 ? wins[0] : null;
    if (!pick) {
      const hint = wins.length === 0 && host.diagnose ? await host.diagnose().catch(() => null) : null;
      throw new DesktopError(
        wins.length === 0
          ? `No window titled ${JSON.stringify(title)}${app ? ` from ${app}` : ''}. Is it open? (desktop_windows lists candidates)${hint ? `\n${hint}` : ''}`
          : `Ambiguous: ${wins.length} windows match. Use the exact title and/or app, or the id:\n${wins.map((w) => `- ${JSON.stringify(w.title)} (${w.app}, id=${w.id})`).join('\n')}`,
      );
    }
    let b = this.bound.get(pick.id);
    const eligible = pick.exePath && this.idleSwitch?.apps.includes(pick.exePath);
    if (opts.prepareBackground && (!eligible || b)) {
      throw new DesktopError('Idle preparation requires a new SSH bind and an allowlisted executable. No focus change.');
    }
    let prepared = false;
    if (!b) {
      if (pick.heldBy) {
        throw new DesktopError(
          `${JSON.stringify(pick.title)} is in use by another agent session (${pick.heldBy}). Two agents never share a window: wait until it is released, or ask the user.`,
        );
      }
      if (pick.elevated) {
        throw new DesktopError(
          `${JSON.stringify(pick.title)} runs with administrator rights. Sidelane does not operate admin windows (too much power, and Windows isolates them). Ask the user to do this step themselves.`,
        );
      }
      await host.lease?.(pick.id, pick.title).catch((e: Error) => {
        throw new DesktopError(/IN_USE/.test(e.message) ? e.message.replace(/^IN_USE: /, '') + ' Wait, or ask the user.' : e.message);
      });
      try {
        const notice = 'SSH: 空闲 10 秒后可切至已有终端 / May switch to an existing Konsole after 10 idle seconds.';
        await this.ensureConsent(pick, eligible ? notice + (opts.reason ? ' ' + opts.reason : '') : opts.reason);
        if (opts.prepareBackground) {
          const signal = opts.signal ? AbortSignal.any([opts.signal, this.closing.signal]) : this.closing.signal;
          signal.throwIfAborted();
          prepared = await this.prepareBackground(host, pick, signal);
        }
      } catch (e) {
        await host.unlease?.(pick.id).catch(() => {});
        throw e;
      }
    }
    if (!opts.add) for (const other of [...this.bound.values()]) if (other.info.id !== pick.id) await this.drop(other);
    this.tripped = null;
    if (!b) {
      const used = new Set([...this.bound.values()].map((x) => x.slot));
      const slot = [...SLOTS].find((s) => !used.has(s)) ?? `W${this.bound.size + 1}`;
      b = { info: pick, slot, ghosted: false, appId: ConsentStore.appId(pick), boundAt: this.now() };
      this.bound.set(pick.id, b);
    }
    this.current = pick.id;
    const state = pick.minimized ? 'It is minimized; that is fine.' : '';
    return [
      `Bound ${b.slot} = ${JSON.stringify(pick.title)} (${pick.app}, id=${pick.id}). Only bound windows are ever touched.`,
      `It does not need to be visible or focused: covered or minimized windows are kept working invisibly while you act, then restored. ${state}`.trim(),
      ...(prepared ? ['Switched the idle remote desktop to Konsole. Take a fresh snapshot before input.'] : []),
      this.groupLine(),
    ].join('\n');
  }

  /** Only before publishing a fresh binding. Never move focus mid-action or revive a stale ref. */
  private async prepareBackground(host: NativeHost, source: WindowInfo, signal: AbortSignal): Promise<boolean> {
    const active = (await host.focusState()).activeWindowId;
    if (!active) throw new DesktopError('Unknown foreground; cannot prepare background input.');
    if (active !== source.id) return false;
    const candidates = (wins: WindowInfo[]) => wins.filter(w => w.exePath === '/usr/bin/konsole' && !w.minimized);
    const terminals = candidates(await host.windows());
    const terminal = terminals[0];
    if (terminals.length !== 1 || terminal.pid === source.pid || terminal.elevated || terminal.heldBy || this.bound.has(terminal.id)) {
      throw new DesktopError('Need one unbound, visible Konsole on the remote desktop.');
    }
    const recheck = async () => {
      const wins = await host.windows();
      const same = (a: WindowInfo, b: WindowInfo) => a.id === b.id && a.pid === b.pid && a.exePath === b.exePath && !a.minimized && !a.elevated && !a.heldBy;
      const targets = candidates(wins);
      if (!wins.some(w => same(w, source) && w.title === source.title) || targets.length !== 1 || !same(targets[0], terminal)
          || this.bound.has(terminal.id) || (await host.focusState()).activeWindowId !== source.id) {
        throw new DesktopError('Window or foreground changed during idle preparation.');
      }
      if (this.consent.store?.get(ConsentStore.appId(source))?.decision === 'deny') throw this.denied(source);
      signal.throwIfAborted();
    };
    await this.idleSwitch!.prepare(source, terminal, recheck, signal);
    signal.throwIfAborted();
    if ((await host.focusState()).activeWindowId !== terminal.id) throw new DesktopError('Cannot verify Konsole foreground. Take no further action.');
    return true;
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
    await this.drop(b);
    return `Released ${b.slot} ${JSON.stringify(b.info.title)}.`;
  }

  /** Give one window back (previous state, lease) and forget it. */
  private async drop(b: Bound): Promise<void> {
    await this.releaseWindow(b);
    this.bound.delete(b.info.id);
    for (const [k, r] of this.refs) if (r.windowId === b.info.id) this.refs.delete(k);
    if (this.current === b.info.id) this.current = this.bound.keys().next().value ?? null;
    const host = await this.host().catch(() => null);
    await host?.unlease?.(b.info.id).catch(() => {});
  }

  // ---------------------------------------------------------------- per-app consent

  /**
   * The user decides which apps an agent may operate. Remembered decisions apply at once; otherwise the
   * user is asked on their desktop (never by the agent, never through the chat), at most once per app and
   * agent session. No answer = refused and nothing saved.
   */
  private async ensureConsent(w: WindowInfo, reason?: string): Promise<void> {
    if (this.remotePrompt && !w.exePath) throw new DesktopError('Remote consent requires a verified executable path.');
    if (!this.remotePrompt && this.consent.mode === 'allow') return;
    const id = ConsentStore.appId(w);
    const rec = this.consent.store?.get(id);
    if (rec?.decision === 'deny') throw this.denied(w);
    if ((!this.remotePrompt && rec?.decision === 'allow') || this.sessionGrants.has(id)) return;
    const pending = this.pendingConsent.get(id);
    if (pending) return pending;
    const p = this.askUser(w, id, reason).finally(() => this.pendingConsent.delete(id));
    this.pendingConsent.set(id, p);
    return p;
  }

  private async askUser(w: WindowInfo, id: string, reason?: string): Promise<void> {
    const host = await this.host();
    const exePath = w.exePath ?? w.app;
    const prompt = this.remotePrompt ?? host.askConsent?.bind(host);
    if (!prompt) {
      throw new DesktopError(
        `The user has not allowed Sidelane to operate ${w.app}, and cannot be asked on this desktop. ` +
          `Tell the user; they can allow it with: sidelane consent allow "${exePath}"`,
      );
    }
    const secs = Math.round(this.consent.timeoutMs / 1000);
    const d = await prompt({ app: w.app, exePath, title: w.title, reason, timeoutMs: this.consent.timeoutMs })
      .catch((e: Error) => {
        throw new DesktopError(`Could not ask the user for permission to operate ${w.app}: ${e.message}`);
      });
    if (this.remotePrompt && (d === 'allow-always' || d === 'deny-always')) throw new DesktopError('Invalid remote decision.');
    if (this.consent.store?.get(id)?.decision === 'deny') throw this.denied(w);
    const save = (decision: 'allow' | 'deny') => this.consent.store?.set(id, { decision, app: w.app, exePath });
    switch (d) {
      case 'allow-always':
        save('allow');
        this.sessionGrants.add(id);
        return;
      case 'allow-once':
        this.sessionGrants.add(id);
        return;
      case 'deny-always':
        save('deny');
        throw this.denied(w);
      case 'deny-once':
        throw new DesktopError(`The user declined to let you operate ${w.app} right now. Do not retry or work around it; ask the user in chat if needed.`);
      default:
        throw new DesktopError(
          `The user did not answer the permission prompt for ${w.app} within ${secs}s (nothing was saved). ` +
            `The prompt expired. Ask the user to watch the corner of their screen for a new notification before retrying desktop_bind.`,
        );
    }
  }

  private denied(w: { app: string; exePath?: string }): DesktopError {
    return new DesktopError(
      `The user does not allow Sidelane to operate ${w.app}. Do not retry or work around it (no other tool either). ` +
        `If the user changes their mind they can run: sidelane consent revoke "${w.exePath ?? w.app}"`,
    );
  }

  /** A revocation ("always deny") applies to the very next action, even for windows already bound. */
  private async checkStillAllowed(b: Bound): Promise<void> {
    if ((!this.remotePrompt && this.consent.mode === 'allow') || !this.consent.store) return;
    if (this.consent.store.get(b.appId)?.decision !== 'deny') return;
    this.sessionGrants.delete(b.appId);
    await this.drop(b);
    throw this.denied(b.info);
  }

  private async unbindAll(): Promise<void> {
    for (const b of [...this.bound.values()]) await this.drop(b);
    this.bound.clear();
    this.refs.clear();
    this.current = null;
  }

  /** Give every window back its previous state (call on shutdown). */
  async close(): Promise<void> {
    this.closing.abort();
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
    if (!now || (this.remotePrompt && ConsentStore.appId(now) !== b.appId)) {
      await this.drop(b);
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

  /**
   * Did the user (or another program) press keys or buttons in the window since the agent last read it?
   * Before an action the agent's refs are then no longer trusted: they are reset and nothing is done
   * until the agent has looked again. Pointer movement alone does not count.
   */
  private async checkActivity(b: Bound, forAction: boolean): Promise<string[]> {
    const host = await this.host();
    const rep = host.activity ? await host.activity([b.info.id]).catch(() => null) : null;
    const a = rep?.available ? rep.windows[b.info.id] : undefined;
    if (!a) return [];
    const t = this.now();
    const since = b.observedAt ?? b.boundAt;
    const name = `${b.slot} ${JSON.stringify(b.info.title)}`;
    const ago = (at: number) => `${Math.max(0, Math.round((t - at) / 1000))}s ago`;
    const userAt = a.userMsAgo == null ? null : t - a.userMsAgo;
    const progAt = a.programMsAgo == null ? null : t - a.programMsAgo;
    const touched: string[] = [];
    if (userAt != null && userAt > since && userAt > (b.seenUserAt ?? -Infinity)) {
      b.seenUserAt = userAt;
      touched.push(`The user pressed keys or clicked in ${name} (${ago(userAt)})`);
    }
    if (progAt != null && progAt > since && progAt > (b.seenProgramAt ?? -Infinity)) {
      b.seenProgramAt = progAt;
      touched.push(
        `${a.program ?? 'Another program'} sent input to ${name} (${ago(progAt)}); never operate one window with two automation tools at once`,
      );
    }
    if (!touched.length) return [];
    if (forAction && b.observedAt !== undefined) {
      for (const [k, r] of this.refs) if (r.windowId === b.info.id) this.refs.delete(k);
      throw new DesktopError(
        `${touched.join('. ')} after your last snapshot, so the window may have changed. Nothing was done and its refs were ` +
          'reset: take a new desktop_snapshot first. If the user is working in it, wait or ask them.',
      );
    }
    return touched.map((s) => `${s}.`);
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
    if (this.writing.has(entry.windowId)) throw new DesktopError('Typing in progress. Wait for verification and take a fresh snapshot.');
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
    await this.checkStillAllowed(b);
    const renamed = await this.verifyIdentity(b);
    const seen = await this.checkActivity(b, false);
    const notes = [...seen, ...(await this.keepRendering(b))];
    this.current = b.info.id;
    const host = await this.host();
    const startedAt = this.now(); // input during the read counts as "after" it: conservative
    const snap = await host.snapshot(b.info.id, 4000);
    b.observedAt = startedAt;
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

  async click(ref: string, opts: { reason?: string; userInstruction?: string } = {}): Promise<string> {
    const { entry: t, b } = this.target(ref);
    if (t.editable) throw new DesktopError(`${ref} is a text field: use desktop_type to fill it (tapping it would only focus it).`);
    if (WINDOW_CONTROL_NAMES.test(t.name.trim()) && t.role === 'button') {
      throw new DesktopError('Refused: window controls (close/minimize/maximize) are never operated by the agent.');
    }
    let finalNote: string | null;
    try {
      finalNote = checkFinalSubmission(this.policy.reserved, [t.label, t.name], opts.userInstruction);
    } catch (e) {
      throw new DesktopError((e as Error).message);
    }
    await this.checkStillAllowed(b);
    await this.verifyIdentity(b);
    const wait = await this.waitForUser(b);
    await this.checkActivity(b, true);
    const notes = await this.keepRendering(b);
    const host = await this.host();
    this.target(ref); // A concurrent write may have started or invalidated this ref while waiting.
    const r = await host.click(b.info.id, t.path, { role: t.role, name: t.name }).catch(stale);
    const ok = await this.checkGuard(r.guard);
    await this.sleep(600); // let the app react before the agent looks again
    return [...wait, ...notes, ...(finalNote ? [finalNote] : []), `Tapped ${truncate(t.label || ref, 60)} in ${b.slot}${opts.reason ? ` (${opts.reason})` : ''}. ${ok}`, 'Take a new desktop_snapshot to see the result.'].join('\n');
  }

  async type(ref: string, text: string): Promise<string> {
    const { entry: t, b } = this.target(ref);
    if (!t.editable) throw new DesktopError(`${ref} is not a text field.`);
    if (t.readonly) throw new DesktopError(`${ref} is read-only (a picker field): tap the 选择 / picker next to it instead.`);
    if (t.protectedText) throw new DesktopError(`${ref} is a password field: ask the user to enter it.`);
    this.writing.add(t.windowId);
    try {
      return await this.typeField(ref, text, t, b);
    } finally {
      this.writing.delete(t.windowId);
    }
  }

  private async typeField(ref: string, text: string, t: RefEntry, b: Bound): Promise<string> {
    await this.checkStillAllowed(b);
    await this.verifyIdentity(b);
    const wait = await this.waitForUser(b);
    await this.checkActivity(b, true);
    const notes = await this.keepRendering(b);
    const host = await this.host();
    if (this.refs.get(ref.trim()) !== t) throw new DesktopError('The snapshot changed. Take a new desktop_snapshot.');
    const expect = t.objectId ? { role: t.role, name: t.name, objectId: t.objectId } : { role: t.role };
    const r = await host.setValue(b.info.id, t.path, text, expect).catch(async (e: Error) => {
      if (e.message.includes('XWAYLAND_STOP:') || (t.objectId && /timed out|helper exited/.test(e.message))) {
        this.tripped = e.message;
        await this.unbindAll().catch(() => {});
        throw new DesktopError('Stopped: ' + e.message + ' Ask the user before re-binding.');
      }
      return stale(e);
    });
    const ok = await this.checkGuard(r.guard);
    await this.sleep(500);
    const readBack = await host.readValue(b.info.id, t.path).catch(() => undefined);
    if (r.inputBackend === 'xwayland') {
      // Discard send/save refs, including any snapshot taken while the edit was in flight.
      for (const [key, entry] of this.refs) if (entry.windowId === b.info.id) this.refs.delete(key);
      if (readBack !== text) throw new DesktopError('Xwayland readback failed. Inspect the draft; do not retry or submit.');
      return [...wait, ...notes, `Typed via Xwayland in ${b.slot}. ${ok}`,
        'The field now reads back the new value. Take a new desktop_snapshot before any further action.'].join('\n');
    }
    const verified =
      readBack === text
        ? 'The field now reads back the new value.'
        : 'The accessibility layer has not reported the new value yet; check with desktop_screenshot or a new snapshot before saving.';
    return [...wait, ...notes, `Typed into ${truncate(t.label || ref, 60)} in ${b.slot}. ${ok}`, verified].join('\n');
  }

  /**
   * Scroll in the background (accessibility, never the mouse wheel): bring `ref` into view, or scroll the
   * window (or the scroll area `ref`) by about `pages` viewports in `direction`.
   */
  async scroll(opts: {
    ref?: string;
    window?: string;
    direction?: 'up' | 'down' | 'left' | 'right';
    pages?: number;
    align?: 'top' | 'bottom' | 'left' | 'right' | 'nearest';
  }): Promise<string> {
    const target = opts.ref ? this.target(opts.ref) : null;
    let b: Bound;
    let op: ScrollOp;
    let what: (d: ScrollDetail) => string;
    if (opts.direction) {
      const direction = opts.direction;
      b = target ? target.b : this.lookup(opts.window);
      const pages = Math.min(Math.max(opts.pages ?? 1, 0.1), 10);
      op = { kind: 'by', direction, pages };
      if (target) {
        op.ref = target.entry.path;
        op.expect = { role: target.entry.role, name: target.entry.name };
      }
      what = (d) =>
        d.moved === false
          ? `Scrolled ${b.slot} ${direction}; it may already have been at the ${direction === 'up' || direction === 'left' ? 'start' : 'end'}.`
          : `Scrolled ${b.slot} ${direction}${d.pixels ? ` by about ${Math.abs(d.pixels)} px` : ''}.`;
    } else if (target) {
      const t = target.entry;
      b = target.b;
      op = { kind: 'intoView', ref: t.path, align: opts.align ?? 'nearest', expect: { role: t.role, name: t.name } };
      what = () => `Scrolled ${truncate(t.label || t.name || t.path, 60)} into view in ${b.slot}.`;
    } else {
      throw new DesktopError('Give a ref to bring into view, or a direction (up/down/left/right) to scroll by pages.');
    }
    const { r, notes, wait } = await this.scrollOp(b, op);
    return [...wait, ...notes, `${what(r.detail ?? {})} ${await this.checkGuard(r.guard)}`, 'Take a new desktop_snapshot to see what is shown now.'].join('\n');
  }

  /**
   * Turn a scroll-wheel picker column (date / time / region pickers, picker-view) so that the item `ref`
   * sits on the selection row. The picker's own confirm button (确定) is pressed separately.
   */
  async pick(ref: string): Promise<string> {
    const { entry: t, b } = this.target(ref);
    const op: ScrollOp = { kind: 'pick', ref: t.path, expect: { role: t.role, name: t.name } };
    const first = await this.scrollOp(b, op);
    await this.checkGuard(first.r.guard);
    // Chromium refreshes the positions of the column's outer containers lazily: when the first pass also
    // moved the page, it measured against a stale column and can stop one row off. A second pass a moment
    // later sees fresh positions and corrects it (it does nothing when the item already sits right).
    await this.sleep(1500);
    const { r } = await this.scrollOp(b, op);
    const { notes, wait } = first;
    const ok = await this.checkGuard(r.guard);
    const d = r.detail ?? {};
    const where = d.centered
      ? 'It now sits on the selection row.'
      : `It ended ${Math.abs(d.offsetPx ?? 0)} px off the selection row: check with desktop_screenshot, and pick again if needed.`;
    return [...wait, ...notes, `Turned the picker in ${b.slot} to ${truncate(t.label || t.name || ref, 40)}. ${ok}`, where,
      'Pickers usually apply only after their confirm button (确定): tap it, then check the field.'].join('\n');
  }

  private async scrollOp(b: Bound, op: ScrollOp) {
    await this.checkStillAllowed(b);
    await this.verifyIdentity(b);
    const wait = await this.waitForUser(b);
    await this.checkActivity(b, true);
    const notes = await this.keepRendering(b);
    const host = await this.host();
    if (!host.scroll) throw new DesktopError(`Background scrolling is not available on ${host.platform}.`);
    const r = await host.scroll(b.info.id, op).catch((e: Error) => {
      if (/UNSUPPORTED/.test(e.message)) throw new DesktopError(e.message.replace(/^UNSUPPORTED: /, ''));
      return stale(e);
    });
    await this.sleep(300);
    return { r, notes, wait };
  }

  async screenshot(window?: string): Promise<{ png: string; mimeType: string; note: string | null }> {
    const b = this.lookup(window);
    await this.checkStillAllowed(b);
    await this.verifyIdentity(b);
    const notes = [...(await this.checkActivity(b, false)), ...(await this.keepRendering(b))];
    if (b.ghosted) await this.sleep(300); // let a just-resumed window paint a fresh frame
    const shot = await (await this.host()).screenshot(b.info.id);
    return { png: shot.png, mimeType: shot.mimeType ?? 'image/png', note: notes.length ? notes.join('\n') : null };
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
