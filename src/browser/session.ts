import { randomUUID } from 'node:crypto';
import type { BridgeLike } from '../bridge.js';
import type {
  AgentTab,
  CdpEventData,
  ConfirmRequest,
  ConfirmResult,
  ControlChanged,
  ControlState,
  DomainAdopted,
  EnsureWindowResult,
  ExtStatus,
  UserFocus,
} from '../protocol.js';
import { HUMAN_CONTROL_MSG, describeAdoption, diffTabs } from './control.js';
import type { Policy } from '../policy/policy.js';
import { assessSensitivity, checkFinalSubmission, normalizeName, truncate } from '../policy/sensitive.js';
import { conflictReason } from '../policy/conflict.js';
import { hostOfUrl, sameSite, siteOf } from '../policy/site.js';
import { keyDef, keyEvents } from './keys.js';
import { parseRef, renderSnapshot, type AXNode, type SnapshotOptions } from './snapshot.js';

export interface SessionOptions {
  /** How long a tool call waits for the extension to (re)connect. */
  connectWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
}

/** Result of an action: text for the model, plus non-fatal warnings. */
export interface ActionResult {
  text: string;
  warnings: string[];
}

export interface Screenshot {
  data: string;
  mimeType: string;
}

interface Point {
  x: number;
  y: number;
}

interface RemoteObjectRef {
  object: { objectId?: string };
}

interface EvalResult<T> {
  result: { value?: T };
  exceptionDetails?: { text?: string };
}

/** Slider captchas and verification widgets: never solved by the agent. */
const CAPTCHA_NAMES = /captcha|recaptcha|hcaptcha|geetest|滑块|拖动.{0,6}(验证|完成|拼图)|滑动.{0,6}(验证|解锁)|安全验证|人机验证|slide to (verify|unlock)|drag the slider/i;

const INTERACTIVE_ANCESTOR_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option', 'checkbox', 'radio', 'switch']);
const OBJECT_GROUP = 'sidelane';

export class SidelaneError extends Error {}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * High-level browser operations on the agent window, built on top of the
 * extension bridge. All page interaction goes through CDP inside the user's
 * own browser profile, so the agent shares the user's logged-in sessions while
 * never moving the OS cursor or taking keyboard focus.
 */
export class BrowserSession {
  private currentTabId: number | null = null;
  private readonly dialogs = new Map<number, DialogInfo>();
  private readonly dialogWaiters = new Map<number, Set<() => void>>();
  private readonly confirmWaiters = new Map<string, (approved: boolean) => void>();
  /** Control state of the whole domain (mirrors the extension, which enforces it). */
  private control: ControlState = 'agent';
  private readonly controlWaiters = new Set<() => void>();
  /** Domain tabs when the user took over, to report what they changed. */
  private takeoverTabs: AgentTab[] | null = null;
  private handback: { note?: string; changes: string } | null = null;
  /** Things that happened in the background (adoptions, blocked file pickers) to tell the agent next time. */
  private notes: string[] = [];
  private readonly connectWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly bridge: BridgeLike,
    private readonly policy: Policy,
    opts: SessionOptions = {},
  ) {
    this.connectWaitMs = opts.connectWaitMs ?? 15_000;
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
    bridge.on('event', (name, data) => this.onEvent(name, data));
    bridge.on('disconnected', () => {
      for (const resolve of this.confirmWaiters.values()) resolve(false);
      this.confirmWaiters.clear();
    });
    bridge.on('connected', () => {
      void this.bridge
        .request<ExtStatus>('ext.status')
        .then((st) => {
          if (st.control) this.control = st.control;
        })
        .catch(() => {});
    });
  }

  // ---------------------------------------------------------------- events

  private onEvent(name: string, data: unknown): void {
    if (name === 'cdp.event') {
      const e = data as CdpEventData;
      if (e.method === 'Page.javascriptDialogOpening') {
        const p = (e.params ?? {}) as { type?: string; message?: string; defaultPrompt?: string };
        if (p.type === 'beforeunload') {
          // The agent initiated the navigation; leaving the page is what it wants.
          void this.bridge
            .request('cdp', { tabId: e.tabId, method: 'Page.handleJavaScriptDialog', params: { accept: true } })
            .catch(() => {});
          return;
        }
        this.dialogs.set(e.tabId, { type: p.type ?? 'alert', message: p.message ?? '', defaultPrompt: p.defaultPrompt });
        for (const wake of this.dialogWaiters.get(e.tabId) ?? []) wake();
        this.dialogWaiters.delete(e.tabId);
      } else if (e.method === 'Page.javascriptDialogClosed') {
        this.dialogs.delete(e.tabId);
      } else if (e.method === 'Page.fileChooserOpened') {
        this.notes.push(
          `Tab [${e.tabId}] tried to open a native file picker. Sidelane blocked it (an OS dialog would pop up over the ` +
            "user's work, and the agent cannot choose local files). Use browser_request_handoff to let the user do it.",
        );
      }
    } else if (name === 'control.changed') {
      const c = data as ControlChanged;
      if (c.control === 'human') {
        this.takeoverTabs = c.tabs ?? [];
        this.handback = null;
      } else {
        this.handback = { note: c.note || undefined, changes: diffTabs(this.takeoverTabs ?? [], c.tabs ?? []) };
        this.takeoverTabs = null;
      }
      this.control = c.control;
      for (const wake of [...this.controlWaiters]) wake();
    } else if (name === 'domain.adopted') {
      this.notes.push(describeAdoption(data as DomainAdopted));
    } else if (name === 'domain.released') {
      this.notes.push('A popup window of the agent domain was closed (e.g. a login popup finished).');
    } else if (name === 'confirm.result') {
      const r = data as ConfirmResult;
      const resolve = this.confirmWaiters.get(r.id);
      if (resolve) {
        this.confirmWaiters.delete(r.id);
        resolve(!!r.approved);
      }
    } else if (name === 'agent.windowClosed') {
      this.currentTabId = null;
      this.dialogs.clear();
    } else if (name === 'cdp.detached') {
      const d = data as { tabId: number };
      this.dialogs.delete(d.tabId);
    }
  }

  // ---------------------------------------------------------------- plumbing

  private async ready(): Promise<void> {
    if (this.bridge.connected) return;
    const ok = await this.bridge.waitForConnection(this.connectWaitMs);
    if (!ok) {
      throw new SidelaneError(
        'The Sidelane browser extension is not connected. Make sure Chrome/Edge is running with the Sidelane ' +
          'extension installed and paired (run `sidelane token` and paste port/token into the extension popup).',
      );
    }
  }

  private async tabs(): Promise<AgentTab[]> {
    return this.bridge.request<AgentTab[]>('agent.tabs');
  }

  /** The tab the agent is working in; creates the agent window if needed. */
  private async tab(): Promise<AgentTab> {
    await this.ready();
    const tabs = await this.tabs();
    if (this.currentTabId !== null) {
      const t = tabs.find((x) => x.tabId === this.currentTabId);
      if (t) return t;
    }
    const active = tabs.find((t) => t.active && t.kind !== 'popup') ?? tabs.find((t) => t.kind !== 'popup') ?? tabs[0];
    if (active) {
      this.currentTabId = active.tabId;
      return active;
    }
    const w = await this.bridge.request<EnsureWindowResult>('agent.ensureWindow', {});
    this.currentTabId = w.tabId;
    return { tabId: w.tabId, url: 'about:blank', title: '', active: true };
  }

  /** Fail fast (with instructions) while the user holds control. The extension enforces this too. */
  private assertAgentControl(): void {
    if (this.control === 'human') throw new SidelaneError(HUMAN_CONTROL_MSG);
  }

  /** The tab to act on, after checking that the agent holds control. */
  private async actTab(): Promise<AgentTab> {
    this.assertAgentControl();
    return this.tab();
  }

  /** Background events the agent has not been told about yet. */
  private drainNotes(): string[] {
    const n = this.notes;
    this.notes = [];
    return n;
  }

  private cdp<T = unknown>(tabId: number, method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    return this.bridge.request<T>('cdp', { tabId, method, params }, timeoutMs);
  }

  private assertNoDialog(tabId: number): void {
    const d = this.dialogs.get(tabId);
    if (d) {
      throw new SidelaneError(
        `A JavaScript ${d.type} dialog is open: ${JSON.stringify(d.message)}. Call browser_handle_dialog first.`,
      );
    }
  }

  /**
   * Pause while the human is busy with the same site (shared session). Another agent session on the
   * same site is reported in any mode: it shares the user's login, cart and tokens with this one. That
   * is a warning, not a pause (two agents waiting for each other would deadlock).
   */
  private async guardConflict(tab: AgentTab, warnings: string[], extraUrl?: string): Promise<void> {
    const { mode, waitMs, siteGroups } = this.policy.conflict;
    const deadline = this.now() + waitMs;
    const hosts = [hostOfUrl(tab.url), hostOfUrl(extraUrl)];
    let first = true;
    for (;;) {
      const focus = await this.bridge.request<UserFocus>('user.focus');
      if (first) {
        for (const p of focus.peers ?? []) {
          if (p.hostname && hosts.some((h) => h && sameSite(h, p.hostname!, siteGroups))) {
            warnings.push(
              `Note: another agent session (${p.label}) is working on ${siteOf(p.hostname)} right now, with the same login. ` +
                'Avoid actions that would clash (cart, checkout, the same form); ask the user if unsure.',
            );
          }
        }
      }
      if (mode === 'ignore') return;
      const reason = conflictReason(focus, hosts, siteGroups);
      if (!reason) return;
      if (mode === 'warn') {
        warnings.push(`Note: ${reason}.`);
        return;
      }
      if (this.now() >= deadline) {
        throw new SidelaneError(
          `Paused: ${reason}. Waited ${Math.round(waitMs / 1000)}s without the user leaving. ` +
            'Nothing was done. Try again later, or ask the user.',
        );
      }
      if (first) first = false;
      await this.sleep(1000);
    }
  }

  /** Ask the human to approve a sensitive action. Resolves true only on explicit approval. */
  private async requestConfirmation(req: Omit<ConfirmRequest, 'id'>, signal?: AbortSignal): Promise<boolean> {
    const id = randomUUID();
    const decision = new Promise<boolean>((resolve) => {
      this.confirmWaiters.set(id, resolve);
    });
    await this.bridge.request('confirm.request', { id, ...req } satisfies ConfirmRequest);

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.policy.confirm.timeoutMs);
    });
    const aborted = new Promise<boolean>((resolve) => {
      if (signal?.aborted) resolve(false);
      signal?.addEventListener('abort', () => resolve(false), { once: true });
    });
    const approved = await Promise.race([decision, timeout, aborted]);
    clearTimeout(timer);
    if (this.confirmWaiters.delete(id)) {
      // Timed out / aborted: withdraw the prompt so a late click cannot approve anything.
      await this.bridge.request('confirm.cancel', { id }).catch(() => {});
    }
    return approved;
  }

  private async guardSensitive(
    tab: AgentTab,
    action: 'click' | 'type' | 'key' | 'select',
    target: { names: string[]; isPassword?: boolean; label: string },
    reason: string | undefined,
    signal: AbortSignal | undefined,
    userInstruction?: string,
  ): Promise<string | null> {
    let finalNote: string | null = null;
    if (action === 'click' || action === 'select' || action === 'key') {
      try {
        finalNote = checkFinalSubmission(this.policy.reserved, target.names, userInstruction);
      } catch (e) {
        throw new SidelaneError((e as Error).message);
      }
    }
    // Payments etc. keep their own confirmation, also when this is a final submission the user asked for.
    const verdict = assessSensitivity(this.policy.confirm, {
      action,
      url: tab.url,
      names: target.names,
      isPassword: target.isPassword,
    });
    if (!verdict.sensitive) return finalNote;
    const approved = await this.requestConfirmation(
      { action, target: target.label, url: tab.url, reason, why: verdict.why ?? 'sensitive action' },
      signal,
    );
    if (!approved) {
      throw new SidelaneError(
        `The user did not approve this action (${verdict.why}). Nothing was done. ` +
          'Do not retry without asking the user.',
      );
    }
    return [finalNote, `User approved: ${verdict.why}.`].filter(Boolean).join(' ');
  }

  private async pageSummary(tabId: number): Promise<string> {
    const t = (await this.tabs()).find((x) => x.tabId === tabId);
    return t ? `Page: ${t.title || '(untitled)'}\nURL: ${t.url}` : 'The tab is gone.';
  }

  private async waitForLoad(tabId: number, timeoutMs = 15_000): Promise<void> {
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      if (this.dialogs.has(tabId)) return;
      try {
        const r = await this.cdp<EvalResult<string>>(
          tabId,
          'Runtime.evaluate',
          { expression: 'document.readyState', returnByValue: true },
          3000,
        );
        if (r.result.value === 'complete') return;
      } catch (e) {
        // The tab is gone (e.g. a popup that closed itself after the click): nothing to wait for.
        if (/does not exist|No tab with id|not in (your|the) Sidelane/i.test((e as Error).message)) return;
        /* otherwise navigating: the context is being replaced */
      }
      await this.sleep(250);
    }
  }

  // ---------------------------------------------------------------- DOM helpers

  private async resolveNode(tabId: number, ref: string): Promise<number> {
    const id = parseRef(ref);
    try {
      await this.cdp(tabId, 'DOM.describeNode', { backendNodeId: id });
    } catch {
      throw new SidelaneError(`Ref ${ref} no longer exists (the page changed). Take a new browser_snapshot.`);
    }
    return id;
  }

  /** Accessible names of the node and of its interactive ancestors. */
  private async targetNames(tabId: number, backendNodeId: number): Promise<{ names: string[]; label: string }> {
    try {
      const { nodes } = await this.cdp<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', {
        backendNodeId,
        fetchRelatives: true,
      });
      const self = nodes.find((n) => n.backendDOMNodeId === backendNodeId) ?? nodes[0];
      const names: string[] = [];
      let label = '';
      if (self) {
        const role = String(self.role?.value ?? '');
        const name = normalizeName(String(self.name?.value ?? ''));
        if (name) names.push(name);
        label = `${role} ${JSON.stringify(truncate(name, 80))}`.trim();
        // Walk up through ancestors that are themselves "actionable" (e.g. span inside a button).
        const byId = new Map(nodes.map((n) => [n.nodeId, n]));
        let cur = self.parentId ? byId.get(self.parentId) : undefined;
        while (cur) {
          const r = String(cur.role?.value ?? '');
          if (INTERACTIVE_ANCESTOR_ROLES.has(r)) {
            const n = normalizeName(String(cur.name?.value ?? ''));
            if (n) names.push(n);
          }
          cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
      }
      return { names, label };
    } catch {
      return { names: [], label: '' };
    }
  }

  private async nodeAttributes(tabId: number, backendNodeId: number): Promise<{ nodeName: string; attrs: Record<string, string> }> {
    const { node } = await this.cdp<{ node: { nodeName: string; attributes?: string[] } }>(tabId, 'DOM.describeNode', {
      backendNodeId,
    });
    const attrs: Record<string, string> = {};
    const a = node.attributes ?? [];
    for (let i = 0; i + 1 < a.length; i += 2) attrs[a[i].toLowerCase()] = a[i + 1];
    return { nodeName: node.nodeName, attrs };
  }

  private async centerOf(tabId: number, backendNodeId: number): Promise<Point> {
    try {
      await this.cdp(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
    } catch {
      /* text nodes and some elements do not support it; quads still work */
    }
    const { quads } = await this.cdp<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId });
    const q = quads.find((qq) => polygonArea(qq) > 1);
    if (!q) throw new SidelaneError('The element is not visible (it has no size on screen).');
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  }

  /** Returns null if the point hits the target (or its descendant/ancestor), else a description of what covers it. */
  private async coveredBy(tabId: number, backendNodeId: number, p: Point): Promise<string | null> {
    try {
      const hit = await this.cdp<{ backendNodeId: number }>(tabId, 'DOM.getNodeForLocation', {
        x: Math.round(p.x),
        y: Math.round(p.y),
        includeUserAgentShadowDOM: false,
        ignorePointerEventsNone: true,
      });
      if (hit.backendNodeId === backendNodeId) return null;
      const [a, b] = await Promise.all([
        this.cdp<RemoteObjectRef>(tabId, 'DOM.resolveNode', { backendNodeId, objectGroup: OBJECT_GROUP }),
        this.cdp<RemoteObjectRef>(tabId, 'DOM.resolveNode', { backendNodeId: hit.backendNodeId, objectGroup: OBJECT_GROUP }),
      ]);
      const related = await this.cdp<EvalResult<boolean>>(tabId, 'Runtime.callFunctionOn', {
        objectId: a.object.objectId,
        functionDeclaration: 'function (o) { return this === o || this.contains(o) || o.contains(this); }',
        arguments: [{ objectId: b.object.objectId }],
        returnByValue: true,
      });
      await this.cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }).catch(() => {});
      if (related.result.value) return null;
      const { nodeName, attrs } = await this.nodeAttributes(tabId, hit.backendNodeId);
      const desc = `<${nodeName.toLowerCase()}${attrs.id ? ` id="${attrs.id}"` : ''}${
        attrs.class ? ` class="${truncate(attrs.class, 60)}"` : ''
      }>`;
      return desc;
    } catch {
      return null; // hit testing is best effort
    }
  }

  private async callOn<T>(tabId: number, backendNodeId: number, fn: string, args: unknown[] = []): Promise<T | undefined> {
    const { object } = await this.cdp<RemoteObjectRef>(tabId, 'DOM.resolveNode', { backendNodeId, objectGroup: OBJECT_GROUP });
    try {
      const r = await this.cdp<EvalResult<T>>(tabId, 'Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: fn,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new SidelaneError(`Page script error: ${r.exceptionDetails.text ?? 'unknown'}`);
      return r.result.value;
    } finally {
      await this.cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: OBJECT_GROUP }).catch(() => {});
    }
  }

  /**
   * Send an input event. If the page opens a JS dialog while handling it (alert() blocks the
   * renderer, so the event is never acknowledged), stop waiting as soon as the dialog appears.
   */
  private async input(tabId: number, method: string, params: Record<string, unknown>): Promise<'ok' | 'dialog'> {
    if (this.dialogs.has(tabId)) return 'dialog';
    let wake: () => void = () => {};
    const dialogOpened = new Promise<'dialog'>((resolve) => {
      wake = () => resolve('dialog');
      let set = this.dialogWaiters.get(tabId);
      if (!set) this.dialogWaiters.set(tabId, (set = new Set()));
      set.add(wake);
    });
    const sent = this.cdp(tabId, method, params).then(() => 'ok' as const);
    sent.catch(() => {}); // may reject late (after the dialog) — already handled via the race
    try {
      return await Promise.race([sent, dialogOpened]);
    } finally {
      this.dialogWaiters.get(tabId)?.delete(wake);
    }
  }

  private async mouseClick(tabId: number, p: Point): Promise<void> {
    const base = { x: p.x, y: p.y, pointerType: 'mouse' };
    const steps = [
      { type: 'mouseMoved', ...base, button: 'none', buttons: 0 },
      { type: 'mousePressed', ...base, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseReleased', ...base, button: 'left', buttons: 0, clickCount: 1 },
    ];
    for (const s of steps) if ((await this.input(tabId, 'Input.dispatchMouseEvent', s)) === 'dialog') return;
  }

  private async pressKeyRaw(tabId: number, name: string): Promise<void> {
    for (const ev of keyEvents(keyDef(name))) if ((await this.input(tabId, 'Input.dispatchKeyEvent', ev)) === 'dialog') return;
  }

  /** Wait briefly for effects of an action (navigation, re-render) and describe the outcome. */
  private async settle(tabId: number, tabsBefore: number): Promise<string> {
    await this.sleep(400);
    await this.waitForLoad(tabId, 8000);
    // Adoption events race with this method; give the extension a moment to report spawned tabs.
    const tabs = await this.tabs();
    if (tabs.length > tabsBefore && this.notes.length === 0) await this.sleep(300);
    const lines: string[] = this.drainNotes();
    const d = this.dialogs.get(tabId);
    if (d) lines.push(`A JavaScript ${d.type} dialog opened: ${JSON.stringify(d.message)}. Call browser_handle_dialog.`);
    if (tabs.length > tabsBefore && lines.length === 0) {
      lines.push(`A new tab opened in the agent domain (${tabs.length} tabs). Use browser_tabs to switch.`);
    }
    lines.push(await this.pageSummary(tabId));
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- public API

  async status(): Promise<string> {
    const lines: string[] = [];
    // A session that just started may still be connecting to the shared service: give it a moment.
    if (!this.bridge.connected) await this.bridge.waitForConnection(3_000);
    if (!this.bridge.connected) {
      lines.push('Extension: NOT connected.');
      return lines.join('\n');
    }
    const st = await this.bridge.request<ExtStatus>('ext.status');
    if (st.control) this.control = st.control;
    lines.push(`Extension: connected (v${st.version})${st.paused ? ' — PAUSED by the user' : ''}`);
    if ((st.domains ?? 0) > 1 || ((st.domains ?? 0) === 1 && st.agentWindowId === null)) {
      lines.push('Other agent sessions also use this browser, each in its own agent window; you only see and touch yours.');
    }
    lines.push(
      this.control === 'human'
        ? 'Control: the USER has taken over (call browser_wait_for_control).'
        : 'Control: agent.',
    );
    if (st.agentWindowId === null) {
      lines.push('Agent window: not open (it opens automatically on the first navigation).');
    } else {
      const tabs = await this.tabs();
      lines.push(`Agent window: open, ${tabs.length} tab(s) in the control domain`);
      for (const t of tabs) lines.push(`  ${this.tabLine(t)}`);
    }
    for (const [tabId, d] of this.dialogs) lines.push(`Dialog open in tab ${tabId}: ${d.type} ${JSON.stringify(d.message)}`);
    return lines.join('\n');
  }

  async navigate(url: string, opts: { newTab?: boolean } = {}): Promise<ActionResult> {
    const warnings: string[] = [];
    if (!/^(https?|file|about|data):/i.test(url)) url = `https://${url}`;
    await this.ready();
    this.assertAgentControl();
    if (opts.newTab) {
      const t = await this.bridge.request<AgentTab>('agent.newTab', { url: 'about:blank' });
      this.currentTabId = t.tabId;
    }
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    await this.guardConflict(tab, warnings, url);
    const r = await this.cdp<{ errorText?: string }>(tab.tabId, 'Page.navigate', { url }, 30_000);
    if (r.errorText) throw new SidelaneError(`Navigation failed: ${r.errorText}`);
    await this.waitForLoad(tab.tabId);
    return { text: [...this.drainNotes(), await this.pageSummary(tab.tabId)].join('\n'), warnings };
  }

  async back(): Promise<ActionResult> {
    const warnings: string[] = [];
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    await this.guardConflict(tab, warnings);
    const h = await this.cdp<{ currentIndex: number; entries: Array<{ id: number }> }>(tab.tabId, 'Page.getNavigationHistory');
    if (h.currentIndex <= 0) throw new SidelaneError('No previous page in this tab.');
    await this.cdp(tab.tabId, 'Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1].id });
    await this.sleep(300);
    await this.waitForLoad(tab.tabId);
    return { text: await this.pageSummary(tab.tabId), warnings };
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<string> {
    const tab = await this.actTab();
    const head = [`Page: ${tab.title || '(untitled)'}`, `URL: ${tab.url}`];
    const d = this.dialogs.get(tab.tabId);
    if (d) {
      // The renderer is blocked until the dialog is handled; the page cannot be read meanwhile.
      return `${head.join('\n')}\n\nA JavaScript ${d.type} dialog is open: ${JSON.stringify(d.message)}${
        d.defaultPrompt !== undefined ? ` (default: ${JSON.stringify(d.defaultPrompt)})` : ''
      }.\nCall browser_handle_dialog to accept or dismiss it.`;
    }
    const { nodes } = await this.cdp<{ nodes: AXNode[] }>(tab.tabId, 'Accessibility.getFullAXTree', {}, 30_000);
    const snap = renderSnapshot(nodes, opts);
    return `${head.join('\n')}\n\n${snap.text}`;
  }

  async click(ref: string, opts: { reason?: string; force?: boolean; userInstruction?: string } = {}, signal?: AbortSignal): Promise<ActionResult> {
    const warnings: string[] = [];
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    const id = await this.resolveNode(tab.tabId, ref);
    await this.guardConflict(tab, warnings);
    const target = await this.targetNames(tab.tabId, id);
    const approval = await this.guardSensitive(tab, 'click', target, opts.reason, signal, opts.userInstruction);
    if (approval) warnings.push(approval);

    const p = await this.centerOf(tab.tabId, id);
    if (!opts.force) {
      const cover = await this.coveredBy(tab.tabId, id, p);
      if (cover) {
        throw new SidelaneError(
          `The target is covered by ${cover} (a popup/overlay?). Close it first, or pass force=true to click anyway.`,
        );
      }
    }
    const before = (await this.tabs()).length;
    await this.mouseClick(tab.tabId, p);
    const outcome = await this.settle(tab.tabId, before);
    return { text: `Clicked ${target.label || ref}.\n${outcome}`, warnings };
  }

  async type(
    ref: string,
    text: string,
    opts: { clear?: boolean; submit?: boolean; reason?: string } = {},
    signal?: AbortSignal,
  ): Promise<ActionResult> {
    const warnings: string[] = [];
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    const id = await this.resolveNode(tab.tabId, ref);
    await this.guardConflict(tab, warnings);
    const target = await this.targetNames(tab.tabId, id);
    const { attrs } = await this.nodeAttributes(tab.tabId, id);
    const isPassword = (attrs.type ?? '').toLowerCase() === 'password';
    const approval = await this.guardSensitive(tab, 'type', { ...target, isPassword }, opts.reason, signal);
    if (approval) warnings.push(approval);

    try {
      await this.cdp(tab.tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: id });
    } catch {
      /* ignore */
    }
    try {
      await this.cdp(tab.tabId, 'DOM.focus', { backendNodeId: id });
    } catch {
      // Not focusable by itself (e.g. a text ref inside a custom input): click it instead.
      await this.mouseClick(tab.tabId, await this.centerOf(tab.tabId, id));
    }
    if (opts.clear !== false) {
      await this.callOn(
        tab.tabId,
        id,
        `function () {
          const el = this.nodeType === 1 ? this : this.parentElement;
          if (!el) return;
          if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && typeof el.select === 'function') { el.select(); return; }
          if (el.isContentEditable) {
            const r = document.createRange(); r.selectNodeContents(el);
            const s = getSelection(); s.removeAllRanges(); s.addRange(r);
          }
        }`,
      );
      if (text === '') await this.pressKeyRaw(tab.tabId, 'Backspace');
    }
    if (text !== '') await this.cdp(tab.tabId, 'Input.insertText', { text });

    const value = await this.callOn<string>(
      tab.tabId,
      id,
      `function () { const el = this.nodeType === 1 ? this : this.parentElement; return el ? String(('value' in el ? el.value : el.textContent) ?? '') : ''; }`,
    ).catch(() => undefined);

    let outcome = '';
    if (opts.submit) {
      const before = (await this.tabs()).length;
      await this.pressKeyRaw(tab.tabId, 'Enter');
      outcome = '\nPressed Enter.\n' + (await this.settle(tab.tabId, before));
    }
    const shown = isPassword ? '(hidden)' : value !== undefined ? JSON.stringify(truncate(value, 120)) : '(unknown)';
    return { text: `Typed into ${target.label || ref}. Field value now: ${shown}${outcome}`, warnings };
  }

  async selectOption(ref: string, option: string, opts: { reason?: string; userInstruction?: string } = {}, signal?: AbortSignal): Promise<ActionResult> {
    const warnings: string[] = [];
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    const id = await this.resolveNode(tab.tabId, ref);
    await this.guardConflict(tab, warnings);
    const target = await this.targetNames(tab.tabId, id);
    const approval = await this.guardSensitive(tab, 'select', { names: [...target.names, option], label: target.label }, opts.reason, signal, opts.userInstruction);
    if (approval) warnings.push(approval);
    const r = await this.callOn<{ ok: boolean; error?: string; text?: string; options?: string[] }>(
      tab.tabId,
      id,
      `function (opt) {
        if (this.tagName !== 'SELECT') return { ok: false, error: 'not a <select> element; click the option instead' };
        const o = Array.from(this.options).find(o => o.value === opt || o.label.trim() === opt || o.text.trim() === opt);
        if (!o) return { ok: false, error: 'option not found', options: Array.from(this.options).map(o => o.text.trim()).slice(0, 50) };
        this.value = o.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, text: o.text.trim() };
      }`,
      [option],
    );
    if (!r?.ok) {
      throw new SidelaneError(`${r?.error ?? 'select failed'}${r?.options ? `. Options: ${JSON.stringify(r.options)}` : ''}`);
    }
    return { text: `Selected ${JSON.stringify(r.text)} in ${target.label || ref}.`, warnings };
  }

  async pressKey(key: string, opts: { reason?: string } = {}, signal?: AbortSignal): Promise<ActionResult> {
    const warnings: string[] = [];
    keyDef(key); // validate early
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    await this.guardConflict(tab, warnings);
    const approval = await this.guardSensitive(tab, 'key', { names: [], label: `key ${key}` }, opts.reason, signal);
    if (approval) warnings.push(approval);
    const before = (await this.tabs()).length;
    await this.pressKeyRaw(tab.tabId, key);
    return { text: `Pressed ${key}.\n${await this.settle(tab.tabId, before)}`, warnings };
  }

  /**
   * Scroll like a mouse wheel, a touchpad or a finger. `ref`: bring that element into view instead.
   * `within`: scroll at that element (inner lists, carousels, maps) instead of the viewport center.
   * input: wheel (default; one notch), touchpad (many small wheel deltas, smooth), touch (finger swipe:
   * touch events, for pages that only react to touch).
   */
  async scroll(
    direction: 'up' | 'down' | 'left' | 'right',
    amount = 600,
    ref?: string,
    opts: { within?: string; input?: 'wheel' | 'touchpad' | 'touch' } = {},
  ): Promise<ActionResult> {
    const warnings: string[] = [];
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    if (ref) {
      const id = await this.resolveNode(tab.tabId, ref);
      await this.cdp(tab.tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: id });
      return { text: `Scrolled ${ref} into view.`, warnings };
    }
    const p = opts.within ? await this.centerOf(tab.tabId, await this.resolveNode(tab.tabId, opts.within)) : await this.viewportCenter(tab.tabId);
    const dx = direction === 'right' ? amount : direction === 'left' ? -amount : 0;
    const dy = direction === 'down' ? amount : direction === 'up' ? -amount : 0;
    const input = opts.input ?? 'wheel';
    if (input === 'touch') {
      // A finger moves the content WITH it: to scroll down, the finger moves up. Real touch points
      // (start / moves / end), so pages that only listen to touch events react too.
      const steps = 10;
      const point = (i: number) => [{ x: p.x - (dx * i) / steps, y: p.y - (dy * i) / steps, id: 1 }];
      await this.input(tab.tabId, 'Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(0) });
      for (let i = 1; i <= steps; i++) {
        await this.input(tab.tabId, 'Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(i) });
        await this.sleep(16);
      }
      await this.input(tab.tabId, 'Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      const steps = input === 'touchpad' ? 12 : 1;
      for (let i = 0; i < steps; i++) {
        await this.cdp(tab.tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: p.x,
          y: p.y,
          deltaX: dx / steps,
          deltaY: dy / steps,
          pointerType: 'mouse',
        });
        if (steps > 1) await this.sleep(16);
      }
    }
    await this.sleep(300);
    const where = opts.within ? ` at ${opts.within}` : '';
    return { text: `Scrolled ${direction} ${amount}px${where} (${input}).`, warnings };
  }

  private async viewportCenter(tabId: number): Promise<Point> {
    const m = await this.cdp<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(tabId, 'Page.getLayoutMetrics');
    return { x: m.cssLayoutViewport.clientWidth / 2, y: m.cssLayoutViewport.clientHeight / 2 };
  }

  /**
   * Two-finger pinch at an element (or the viewport center). Zooms the page's visual viewport like a
   * touchpad pinch - never the browser's per-site zoom setting, which would persist for the user.
   */
  async pinch(scale: number, ref?: string): Promise<ActionResult> {
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    if (!(scale > 0.1 && scale < 10)) throw new SidelaneError('scale must be between 0.1 and 10 (e.g. 2 = zoom in, 0.5 = zoom out).');
    const p = ref ? await this.centerOf(tab.tabId, await this.resolveNode(tab.tabId, ref)) : await this.viewportCenter(tab.tabId);
    await this.cdp(tab.tabId, 'Input.synthesizePinchGesture', { x: p.x, y: p.y, scaleFactor: scale, gestureSourceType: 'mouse' /* touchpad pinch: pages get ctrl+wheel */ }, 30_000);
    await this.sleep(300);
    return { text: `Pinched ${scale > 1 ? 'out (zoom in)' : 'in (zoom out)'} x${scale}${ref ? ` at ${ref}` : ''}.`, warnings: [] };
  }

  /** Move the pointer onto an element (menus that open on hover, tooltips). */
  async hover(ref: string): Promise<ActionResult> {
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    const id = await this.resolveNode(tab.tabId, ref);
    const p = await this.centerOf(tab.tabId, id);
    await this.input(tab.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none', buttons: 0, pointerType: 'mouse' });
    await this.sleep(300);
    return { text: `Hovering over ${ref}.`, warnings: [] };
  }

  /**
   * Drag with the mouse from an element to another element or by an offset (sliders, sortable lists,
   * resizers). Captcha sliders are the user's: a drag on something that looks like one is refused.
   */
  async drag(
    from: string,
    to: { ref?: string; dx?: number; dy?: number },
    opts: { reason?: string; userInstruction?: string } = {},
    signal?: AbortSignal,
  ): Promise<ActionResult> {
    const warnings: string[] = [];
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    const id = await this.resolveNode(tab.tabId, from);
    await this.guardConflict(tab, warnings);
    const target = await this.targetNames(tab.tabId, id);
    if (target.names.some((n) => CAPTCHA_NAMES.test(n)) || CAPTCHA_NAMES.test(tab.title)) {
      throw new SidelaneError('Refused: this looks like a captcha / verification slider. Those are for the user: call browser_request_handoff.');
    }
    const approval = await this.guardSensitive(tab, 'click', target, opts.reason, signal, opts.userInstruction);
    if (approval) warnings.push(approval);
    const a = await this.centerOf(tab.tabId, id);
    const b = to.ref ? await this.centerOf(tab.tabId, await this.resolveNode(tab.tabId, to.ref)) : { x: a.x + (to.dx ?? 0), y: a.y + (to.dy ?? 0) };
    if (!to.ref && !to.dx && !to.dy) throw new SidelaneError('Give a target ref, or dx/dy in CSS pixels.');
    const base = { pointerType: 'mouse' };
    await this.input(tab.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y, button: 'none', buttons: 0, ...base });
    await this.input(tab.tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', buttons: 1, clickCount: 1, ...base });
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      const x = a.x + ((b.x - a.x) * i) / steps;
      const y = a.y + ((b.y - a.y) * i) / steps;
      await this.input(tab.tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1, ...base });
      await this.sleep(16);
    }
    await this.input(tab.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', buttons: 0, clickCount: 1, ...base });
    const before = (await this.tabs()).length;
    const outcome = await this.settle(tab.tabId, before);
    return { text: `Dragged ${target.label || from} to ${to.ref ?? `${to.dx ?? 0},${to.dy ?? 0}`}.\n${outcome}`, warnings };
  }

  async waitFor(opts: { text?: string; textGone?: string; timeoutMs?: number; ms?: number }): Promise<string> {
    const tab = await this.actTab();
    if (opts.ms) await this.sleep(Math.min(opts.ms, 60_000));
    if (!opts.text && !opts.textGone) return `Waited ${opts.ms ?? 0} ms.\n${await this.pageSummary(tab.tabId)}`;
    const deadline = this.now() + Math.min(opts.timeoutMs ?? 10_000, 120_000);
    while (this.now() < deadline) {
      this.assertNoDialog(tab.tabId);
      try {
        const r = await this.cdp<EvalResult<string>>(
          tab.tabId,
          'Runtime.evaluate',
          { expression: 'document.body ? document.body.innerText : ""', returnByValue: true },
          5000,
        );
        const body = r.result.value ?? '';
        const okText = !opts.text || body.includes(opts.text);
        const okGone = !opts.textGone || !body.includes(opts.textGone);
        if (okText && okGone) return `Condition met.\n${await this.pageSummary(tab.tabId)}`;
      } catch {
        /* page navigating */
      }
      await this.sleep(500);
    }
    throw new SidelaneError(`Timed out waiting for ${opts.text ? `text ${JSON.stringify(opts.text)}` : ''}${
      opts.textGone ? ` text ${JSON.stringify(opts.textGone)} to disappear` : ''
    }.`);
  }

  async screenshot(): Promise<Screenshot> {
    const tab = await this.actTab();
    this.assertNoDialog(tab.tabId);
    try {
      const r = await this.cdp<{ data: string }>(tab.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 }, 10_000);
      return { data: r.data, mimeType: 'image/jpeg' };
    } catch (e) {
      throw new SidelaneError(
        `Screenshot failed (${(e as Error).message}). If the agent window is minimized or fully covered, the browser ` +
          'stops painting it. Keep it at least partly visible, or start the browser with ' +
          '--disable-backgrounding-occluded-windows. browser_snapshot works regardless.',
      );
    }
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<string> {
    const tab = await this.actTab();
    const d = this.dialogs.get(tab.tabId);
    if (!d) return 'No dialog is open.';
    await this.cdp(tab.tabId, 'Page.handleJavaScriptDialog', { accept, ...(promptText !== undefined ? { promptText } : {}) });
    this.dialogs.delete(tab.tabId);
    await this.sleep(200);
    return `${accept ? 'Accepted' : 'Dismissed'} the ${d.type} dialog.\n${await this.pageSummary(tab.tabId)}`;
  }

  private tabLine(t: AgentTab): string {
    return `${t.tabId === this.currentTabId ? '*' : ' '} [${t.tabId}]${t.kind === 'popup' ? ' (popup window)' : ''} ${
      t.title || '(untitled)'
    } — ${t.url}`;
  }

  async tabsAction(action: 'list' | 'new' | 'select' | 'close', opts: { tabId?: number; url?: string } = {}): Promise<string> {
    await this.ready();
    if (action !== 'list') this.assertAgentControl();
    if (action === 'new') {
      const t = await this.bridge.request<AgentTab>('agent.newTab', { url: 'about:blank' });
      this.currentTabId = t.tabId;
      if (opts.url) await this.navigate(opts.url);
    } else if (action === 'select') {
      if (opts.tabId === undefined) throw new SidelaneError('tabId is required for select.');
      await this.bridge.request('agent.selectTab', { tabId: opts.tabId });
      this.currentTabId = opts.tabId;
    } else if (action === 'close') {
      const id = opts.tabId ?? this.currentTabId;
      if (id === null || id === undefined) throw new SidelaneError('No tab to close.');
      await this.bridge.request('agent.closeTab', { tabId: id });
      this.dialogs.delete(id);
      if (id === this.currentTabId) this.currentTabId = null;
    }
    const tabs = await this.tabs();
    if (tabs.length === 0) return 'The agent window is not open.';
    if (this.currentTabId === null || !tabs.some((t) => t.tabId === this.currentTabId)) {
      this.currentTabId = (tabs.find((t) => t.active && t.kind !== 'popup') ?? tabs[0]).tabId;
    }
    return [...this.drainNotes(), ...tabs.map((t) => this.tabLine(t))].join('\n');
  }

  /**
   * Wait until the user hands control back (or the timeout passes). Returns the user's note and
   * what changed in the control domain while they had it.
   */
  async waitForControl(timeoutMs = 300_000, signal?: AbortSignal): Promise<string> {
    await this.ready();
    const st = await this.bridge.request<ExtStatus>('ext.status');
    if (st.control) this.control = st.control;
    const deadline = this.now() + timeoutMs;
    while (this.control === 'human') {
      const left = deadline - this.now();
      if (left <= 0 || signal?.aborted) {
        return `The user still has control after ${Math.round(timeoutMs / 1000)} s. Call browser_wait_for_control again to keep waiting.`;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.controlWaiters.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.controlWaiters.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    const hb = this.handback;
    this.handback = null;
    if (!hb) return 'You have control (the user has not taken over).';
    this.currentTabId = null; // the user may have switched tabs; act on the active one
    return [
      'The user handed control back to you.',
      hb.note ? `Their note: ${JSON.stringify(hb.note)}` : 'They left no note.',
      'Changes while the user had control:',
      hb.changes,
      ...this.drainNotes(),
      'Take a fresh browser_snapshot before acting: earlier refs are probably stale.',
    ].join('\n');
  }

  /** Ask the human to take over (captcha, login, file upload, payment, anything the agent should not do). */
  async requestHandoff(reason: string): Promise<string> {
    await this.ready();
    if (this.control === 'human') return 'The user already has control. Call browser_wait_for_control.';
    await this.bridge.request('control.request', { id: randomUUID(), reason });
    return (
      'Asked the user to take over (system notification + extension badge). Nothing changes until they click ' +
      '"Take over". Call browser_wait_for_control to wait for them to finish and hand back.'
    );
  }

  async closeWindow(): Promise<string> {
    await this.ready();
    this.assertAgentControl();
    await this.bridge.request('agent.closeWindow');
    this.currentTabId = null;
    this.dialogs.clear();
    return 'Closed the agent window.';
  }
}

function polygonArea(q: number[]): number {
  let a = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    a += q[i * 2] * q[j * 2 + 1] - q[j * 2] * q[i * 2 + 1];
  }
  return Math.abs(a) / 2;
}
