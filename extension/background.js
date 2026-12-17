// Sidelane extension service worker.
//
// Connects to the local Sidelane service (ws://127.0.0.1:<port>/sidelane), and executes its requests
// inside THIS browser profile. Several agent sessions can use the browser at once: each one is a
// CONTROL DOMAIN of its own, named by the `domain` id that the service puts on every request (an agent
// cannot pick another session's id).
//
// A CONTROL DOMAIN is everything one agent session may touch:
//   - its agent window (tab group "Sidelane · <agent>"), created unfocused
//   - any tab or popup window spawned from one of its tabs (opener lineage: target=_blank links,
//     window.open popups such as OAuth/payment windows), adopted automatically; a spawned tab that
//     lands in one of the user's windows (or another agent's window) is pulled into its agent window
//   - nothing else: the user's own tabs and other agents' windows are never controllable by it
//
// CONTROL STATE - one switch per domain:
//   agent: the agent acts, its windows stay in the background, native file pickers are intercepted
//   human: the agent is blocked (it waits), its windows come to the front, the page behaves normally
//   Toggle: extension popup (one row per agent), keyboard shortcut (default Alt+Shift+S: the agent
//   window you are in, else the agent that acted last), or the "take over" button of a handoff request.
//
// Protocol: see src/protocol.ts in the repository.

const DEFAULT_PORT = 47821;
const WS_PATH = '/sidelane';
const PROTOCOL = 2;
const PING_MS = 20_000;
const CONFIRM_PREFIX = 'sidelane-confirm:';
const HANDOFF_PREFIX = 'sidelane-handoff:';
/**
 * Attribution windows. Browsers only let a page open tabs/windows during "transient user activation"
 * (about 5 s after a real input), so a tab spawned by a domain page appears shortly after an agent input.
 * - with an opener tab in a domain: within OPENER_ATTRIBUTION_MS of that domain's last input
 * - without any opener (noopener popups): only popup-type windows, within NO_OPENER_ATTRIBUTION_MS,
 *   and only if exactly ONE domain acted in that time (otherwise nobody gets it: never guess)
 * openerTabId alone is NOT proof: the browser also sets it for tabs created "next to" the active tab.
 */
const OPENER_ATTRIBUTION_MS = 5_000;
const NO_OPENER_ATTRIBUTION_MS = 2_000;
/** Another agent that acted this recently on the same site is reported (they share the user's logins). */
const PEER_ACTIVE_MS = 15_000;

// DevTools methods the server may use. Deliberately excludes cookie/storage
// export (Network.getCookies, Storage.*), Target.*, Browser.*, file upload, etc.
// The agent may act AS the user inside the browser, but never extract credentials.
const CDP_ALLOWED = new Set([
  'Page.navigate',
  'Page.reload',
  'Page.captureScreenshot',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
  'Page.navigateToHistoryEntry',
  'Page.handleJavaScriptDialog',
  'DOM.describeNode',
  'DOM.resolveNode',
  'DOM.getContentQuads',
  'DOM.getBoxModel',
  'DOM.scrollIntoViewIfNeeded',
  'DOM.focus',
  'DOM.getNodeForLocation',
  'Accessibility.getFullAXTree',
  'Accessibility.getPartialAXTree',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  // gestures rendered by the page itself (touchpad / finger scroll, pinch, touch): renderer-side only,
  // they never change browser settings (unlike Ctrl+wheel, which would change the site's saved zoom)
  'Input.synthesizeScrollGesture',
  'Input.synthesizePinchGesture',
  'Input.dispatchTouchEvent',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Runtime.releaseObjectGroup',
]);

const FORWARDED_EVENTS = new Set(['Page.javascriptDialogOpening', 'Page.javascriptDialogClosed', 'Page.fileChooserOpened']);

// Methods that still work while the user has paused Sidelane (kill switch).
const ALLOWED_WHILE_PAUSED = new Set(['ext.status', 'user.focus', 'agent.tabs', 'agent.closeWindow', 'confirm.cancel']);
// Methods that still work while the user has taken over (the agent may only look at metadata and wait).
const ALLOWED_WHILE_HUMAN = new Set(['ext.status', 'user.focus', 'agent.tabs', 'confirm.cancel', 'control.request']);

const HUMAN_CONTROL_MSG =
  'The user has taken over the agent window (one-click takeover). Do not act now. ' +
  'Call browser_wait_for_control to wait until they hand control back.';

const t = (key, subs) => chrome.i18n.getMessage(key, subs) || key;

/** @type {WebSocket | null} */
let ws = null;
let authed = false;
let connecting = false;
let backoffUntil = 0;
const attached = new Set();
/** domain id -> { at, host }: when and where each agent last acted (memory only). */
const activity = new Map();
/** windowId -> [previous active tabId, current active tabId] (to undo tab activations in the user's windows). */
const activeHistory = new Map();
/** popup windowId -> adoption time (to undo the focus grab that follows window creation). */
const freshPopups = new Map();
/** Tabs the extension itself creates for an agent (they belong in that agent's window). */
const agentCreatedTabs = new Set();
/** windowId -> deadline: the extension is creating a tab in THIS agent window (never a global flag:
    a user tab landing in another agent's window meanwhile must not be taken for an agent tab). */
const creatingIn = new Map();
/** Released domains (session ended) -> when: their late requests are refused (a barrier against races). */
const released = new Map();
const RELEASED_KEEP_MS = 60_000;
/** Serializes read-modify-write of the question lists (pending confirmations, handoff requests). */
let questionLock = Promise.resolve();
function locked(fn) {
  const p = questionLock.then(fn, fn);
  questionLock = p.catch(() => {});
  return p;
}
/** Normal, non-domain windows the user focused, most recent first (where evicted tabs go). */
let recentUserWindows = [];
/** Tabs the extension is moving itself (ignore their onAttached). */
const selfMoving = new Set();

// ------------------------------------------------------------------ state

async function settings() {
  const s = await chrome.storage.local.get(['port', 'token', 'paused']);
  return { port: Number(s.port) || DEFAULT_PORT, token: s.token || '', paused: !!s.paused };
}

async function setConn(status, detail = '') {
  await chrome.storage.session.set({ conn: { status, detail, at: Date.now() } });
  await updateBadge();
}

/**
 * Domains: { [id]: { id, label, windowId, groupId, popups: number[], control: 'agent'|'human' } }.
 * Cached in memory (one service worker = one thread) and written through to storage.session, which
 * survives service-worker restarts and is read by the popup.
 */
let D = null;

async function domains() {
  if (!D) {
    D = (await chrome.storage.session.get('domains')).domains || {};
    for (const d of Object.values(D)) {
      if (d.windowId == null || !(await chrome.windows.get(d.windowId).catch(() => null))) delete D[d.id];
    }
  }
  return D;
}

async function commit() {
  await chrome.storage.session.set({ domains: D || {} });
  await updateBadge();
}

/** The domain of a request; a session without an agent window yet gets a transient record. */
async function domainOf(p) {
  const id = p && p.domain;
  if (typeof id !== 'string' || !id) throw new Error('Request without a domain: update the Sidelane server (it must speak protocol 2).');
  const all = await domains();
  const d = all[id];
  if (d) {
    if (p.label && d.label !== p.label) d.label = String(p.label).slice(0, 60);
    return d;
  }
  return { id, label: String(p.label || 'agent').slice(0, 60), windowId: null, groupId: null, popups: [], control: 'agent' };
}

/** Refuse requests of a session that has ended (they may still be in flight when the release arrives). */
function assertLive(id) {
  const at = released.get(id);
  if (at != null && Date.now() - at < RELEASED_KEEP_MS) throw new Error('This agent session has ended.');
  if (at != null) released.delete(id);
}

function windowsOf(d) {
  return d.windowId == null ? [] : [d.windowId, ...(d.popups || [])];
}

/** The domain a window belongs to (main window or adopted popup), or null. */
async function domainOfWindow(windowId) {
  for (const d of Object.values(await domains())) if (windowsOf(d).includes(windowId)) return d;
  return null;
}

async function updateBadge() {
  const [{ pending = [], handoffs = [], conn, domains: ds = {} }, { paused }] = await Promise.all([
    chrome.storage.session.get(['pending', 'handoffs', 'conn', 'domains']),
    chrome.storage.local.get('paused'),
  ]);
  const list = Object.values(ds);
  let text = '';
  let color = '#6d28d9';
  let title = 'Sidelane';
  if (pending.length || handoffs.length) {
    text = String(pending.length + handoffs.length);
    color = '#dc2626';
    title = pending.length ? t('confirmTitle') : t('handoffTitle');
  } else if (paused) {
    text = 'OFF';
    color = '#6b7280';
    title = t('statusPaused');
  } else if (list.some((d) => d.control === 'human')) {
    text = 'YOU';
    color = '#ea580c';
    title = t('controlHuman');
  } else if (conn?.status === 'connected') {
    text = list.length > 1 ? `ON${list.length}` : 'ON';
    color = '#16a34a';
    title = `${t('statusConnected')}${list.length ? ` · ${list.map((d) => d.label).join(', ')}` : ''}`;
  } else if (conn?.status === 'unauthorized' || conn?.status === 'outdated') {
    text = '!';
    color = '#d97706';
    title = t(conn.status === 'outdated' ? 'statusOutdated' : 'statusUnauthorized');
  }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setTitle({ title });
}

// ------------------------------------------------------------------ connection

async function connect() {
  if (connecting || Date.now() < backoffUntil) return;
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  connecting = true;
  try {
    const { port, token } = await settings();
    if (!token) {
      await setConn('unpaired');
      return;
    }
    const sock = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`);
    ws = sock;
    authed = false;
    sock.onopen = () => {
      sock.send(
        JSON.stringify({
          type: 'hello',
          token,
          protocol: PROTOCOL,
          extVersion: chrome.runtime.getManifest().version,
          userAgent: navigator.userAgent,
        }),
      );
    };
    sock.onmessage = (ev) => onMessage(sock, ev.data);
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      ws = null;
      authed = false;
      if (ev.code === 4002) backoffUntil = Date.now() + 30_000; // another browser took over
      const status = ev.code === 4001 ? 'unauthorized' : ev.code === 4004 ? 'outdated' : 'disconnected';
      void setConn(status, ev.reason || '');
    };
    sock.onerror = () => {
      /* onclose follows */
    };
  } catch (e) {
    await setConn('disconnected', String(e));
  } finally {
    connecting = false;
  }
}

function reconnect() {
  backoffUntil = 0;
  if (ws) {
    const s = ws;
    ws = null;
    authed = false;
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  void connect();
}

function send(msg) {
  if (ws && authed && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function emit(event, data) {
  send({ type: 'evt', event, data });
}

async function onMessage(sock, data) {
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    return;
  }
  if (msg.type === 'welcome') {
    if ((msg.protocol || 1) < PROTOCOL) {
      // An old server would not name domains: refuse to serve it rather than mix agents.
      sock.close(4004, 'server too old');
      return;
    }
    authed = true;
    await setConn('connected');
    return;
  }
  if (!authed || msg.type !== 'req') return;
  let reply;
  try {
    const result = await handle(msg.method, msg.params || {});
    reply = { type: 'res', id: msg.id, ok: true, result };
  } catch (e) {
    reply = { type: 'res', id: msg.id, ok: false, error: e && e.message ? e.message : String(e) };
  }
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
}

// ------------------------------------------------------------------ request handlers

async function handle(method, p) {
  // Service-level requests (not on behalf of one agent).
  if (method === 'domain.retain') return retainDomains(Array.isArray(p.domains) ? p.domains : []);
  const d = await domainOf(p);
  if (method === 'domain.release') return releaseDomain(d.id);
  assertLive(d.id);
  const { paused } = await settings();
  if (paused && !ALLOWED_WHILE_PAUSED.has(method)) {
    throw new Error('Sidelane is paused by the user (extension popup). Ask the user to resume it.');
  }
  if (d.control === 'human' && !ALLOWED_WHILE_HUMAN.has(method)) {
    throw new Error(HUMAN_CONTROL_MSG);
  }
  switch (method) {
    case 'ext.status':
      return {
        version: chrome.runtime.getManifest().version,
        paused,
        control: d.control,
        agentWindowId: d.windowId,
        popupWindowIds: d.popups || [],
        domains: Object.keys(await domains()).length,
      };
    case 'agent.ensureWindow':
      return ensureWindow(d);
    case 'agent.tabs':
      return listDomainTabs(d);
    case 'agent.newTab':
      return newTab(d, p);
    case 'agent.selectTab':
      await assertDomainTab(d, p.tabId);
      await chrome.tabs.update(p.tabId, { active: true }); // does not focus the window
      return true;
    case 'agent.closeTab':
      await assertDomainTab(d, p.tabId);
      await chrome.tabs.remove(p.tabId);
      return true;
    case 'agent.closeWindow':
      return closeDomain(d);
    case 'cdp':
      return cdp(d, p);
    case 'user.focus':
      return userFocus(d);
    case 'confirm.request':
      return confirmRequest(d, p);
    case 'confirm.cancel':
      return confirmCancel(p.id, d.id);
    case 'control.request':
      return handoffRequest(d, p);
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

/** domain id -> window creation in progress (concurrent requests of one agent must not open two windows). */
const creating = new Map();

function ensureWindow(d) {
  const busy = creating.get(d.id);
  if (busy) return busy;
  const p = ensureWindowNow(d).finally(() => creating.delete(d.id));
  creating.set(d.id, p);
  return p;
}

async function ensureWindowNow(d) {
  if (d.windowId != null) {
    const tabs = await chrome.tabs.query({ windowId: d.windowId }).catch(() => []);
    if (tabs.length) {
      const active = tabs.find((x) => x.active) || tabs[0];
      return { windowId: d.windowId, tabId: active.id, created: false };
    }
  }
  // focused:false => the window opens inactive; the user's keyboard focus stays where it is.
  const win = await chrome.windows.create({ url: 'about:blank', focused: false, type: 'normal', width: 1280, height: 900 });
  const tabId = win.tabs[0].id;
  agentCreatedTabs.add(tabId);
  if (released.has(d.id)) {
    // The session ended while the window was being created: never leave a controllable orphan.
    await chrome.windows.remove(win.id).catch(() => {});
    throw new Error('This agent session has ended.');
  }
  const all = await domains();
  Object.assign(d, { windowId: win.id, groupId: null, popups: [], control: d.control || 'agent' });
  all[d.id] = d;
  await commit();
  await addToGroup(d, [tabId]);
  return { windowId: win.id, tabId, created: true };
}

function groupTitle(d, control) {
  return `${t(control === 'human' ? 'groupTitleHuman' : 'groupTitle')} · ${d.label}`;
}

async function addToGroup(d, tabIds) {
  try {
    let groupId;
    if (d.groupId != null) {
      const g = await chrome.tabGroups.get(d.groupId).catch(() => null);
      if (g && g.windowId === d.windowId) groupId = d.groupId;
    }
    groupId = await chrome.tabs.group(groupId != null ? { groupId, tabIds } : { tabIds, createProperties: { windowId: d.windowId } });
    if (d.groupId !== groupId) {
      d.groupId = groupId;
      await commit();
    }
    await styleGroup(d);
  } catch {
    /* tab groups unsupported in this browser: the window itself is the marker */
  }
}

async function styleGroup(d) {
  if (d.groupId == null) return;
  await chrome.tabGroups
    .update(d.groupId, d.control === 'human' ? { title: groupTitle(d, 'human'), color: 'orange' } : { title: groupTitle(d, 'agent'), color: 'purple' })
    .catch(() => {});
}

async function listDomainTabs(d) {
  const out = [];
  for (const windowId of windowsOf(d)) {
    const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
    for (const x of tabs) {
      out.push({
        tabId: x.id,
        url: x.url || x.pendingUrl || '',
        title: x.title || '',
        active: !!x.active,
        windowId,
        kind: windowId === d.windowId ? 'main' : 'popup',
      });
    }
  }
  return out;
}

async function newTab(d, { url }) {
  const { windowId } = await ensureWindow(d);
  const safe = isAllowedUrl(url) ? url : 'about:blank';
  creatingIn.set(windowId, Date.now() + 2_000);
  const tab = await chrome.tabs.create({ windowId, url: safe, active: false });
  agentCreatedTabs.add(tab.id);
  await chrome.tabs.update(tab.id, { active: true }); // documented not to focus the window
  await addToGroup(d, [tab.id]);
  return { tabId: tab.id, url: safe, title: '', active: true, windowId, kind: 'main' };
}

async function closeDomain(d) {
  const all = await domains();
  for (const id of d.popups || []) await chrome.windows.remove(id).catch(() => {});
  if (d.windowId != null) await chrome.windows.remove(d.windowId).catch(() => {});
  delete all[d.id];
  activity.delete(d.id);
  await commit();
  return true;
}

/** Tabs worth keeping for the user: anything but blank pages. */
function meaningful(tab) {
  const u = tab.url || tab.pendingUrl || '';
  return u && u !== 'about:blank' && !u.startsWith('chrome://newtab');
}

/**
 * The agent session ended. Its windows stop being agent-controllable: the debugger is detached, open
 * questions are withdrawn, and the windows are closed if they only hold blank pages - otherwise they
 * are left to the user (group renamed "ended"), who may want to look at the result.
 */
async function releaseDomain(id) {
  released.set(id, Date.now());
  for (const [k, at] of released) if (Date.now() - at > RELEASED_KEEP_MS) released.delete(k);
  const all = await domains();
  const d = all[id];
  activity.delete(id);
  await withdrawQuestions((x) => x.domain === id);
  if (!d) return false;
  delete all[id];
  await commit();
  const tabs = await listDomainTabs(d);
  for (const tab of tabs) {
    if (attached.has(tab.tabId)) {
      await chrome.debugger.detach({ tabId: tab.tabId }).catch(() => {});
      attached.delete(tab.tabId);
    }
  }
  const live = await Promise.all(tabs.map((x) => chrome.tabs.get(x.tabId).catch(() => null)));
  if (!live.some((x) => x && meaningful(x))) {
    for (const w of windowsOf(d)) await chrome.windows.remove(w).catch(() => {});
  } else if (d.groupId != null) {
    await chrome.tabGroups.update(d.groupId, { title: `${t('groupTitle')} · ${d.label} · ${t('ended')}`, color: 'grey' }).catch(() => {});
  }
  return true;
}

/** After the service restarted: domains of sessions that did not come back are released. */
async function retainDomains(ids) {
  const keep = new Set(ids);
  for (const id of Object.keys(await domains())) if (!keep.has(id)) await releaseDomain(id);
  return true;
}

async function assertDomainTab(d, tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`Tab ${tabId} does not exist`);
  }
  if (!windowsOf(d).includes(tab.windowId)) {
    throw new Error('Refused: that tab is not in your Sidelane agent window');
  }
  return tab;
}

function isAllowedUrl(url) {
  return typeof url === 'string' && (/^https?:\/\//i.test(url) || url === 'about:blank');
}

function hostOf(url) {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

async function ensureAttached(d, tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // After a service-worker restart we may still be attached from before.
    if (!/already attached/i.test(String(e && e.message))) throw e;
  }
  attached.add(tabId);
  const send = (m, p) => chrome.debugger.sendCommand({ tabId }, m, p).catch(() => {});
  await send('Page.enable');
  // Make the page behave as if focused although its window is not (no OS focus needed).
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  // Native file pickers are OS dialogs that would pop up over the user's work: intercept them
  // while the agent is in control (the agent is told; the user can take over to pick a file).
  await send('Page.setInterceptFileChooserDialog', { enabled: d.control !== 'human' });
}

async function cdp(d, { tabId, method, params }) {
  if (!CDP_ALLOWED.has(method)) throw new Error(`DevTools method not allowed by Sidelane: ${method}`);
  if (method === 'Page.navigate' && !isAllowedUrl(params && params.url)) {
    throw new Error('Refused: only http(s) URLs can be opened');
  }
  const tab = await assertDomainTab(d, tabId);
  await ensureAttached(d, tabId);
  assertLive(d.id); // released while attaching: do nothing
  if (method.startsWith('Input.') || method === 'Page.navigate') {
    activity.set(d.id, { at: Date.now(), host: hostOf(method === 'Page.navigate' ? params.url : tab.url || tab.pendingUrl) });
  }
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

async function detachAll() {
  const targets = await chrome.debugger.getTargets();
  const domainWins = Object.values(await domains()).flatMap(windowsOf);
  for (const target of targets) {
    if (!target.attached || target.tabId == null) continue;
    if (!attached.has(target.tabId)) {
      const tab = await chrome.tabs.get(target.tabId).catch(() => null);
      if (!tab || !domainWins.includes(tab.windowId)) continue;
    }
    await chrome.debugger.detach({ tabId: target.tabId }).catch(() => {});
  }
  attached.clear();
}

async function userFocus(d) {
  const now = Date.now();
  const peers = Object.values(await domains())
    .filter((x) => x.id !== d.id && now - (activity.get(x.id)?.at ?? 0) < PEER_ACTIVE_MS)
    .map((x) => ({ label: x.label, hostname: activity.get(x.id)?.host ?? null }));
  let w;
  try {
    w = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal', 'popup'] });
  } catch {
    return { chromeFocused: false, peers };
  }
  const active = (w.tabs || []).find((x) => x.active);
  // Only the hostname leaves the browser - never full URLs of the user's tabs.
  const hostname = active && active.url ? hostOf(active.url) : null;
  return { chromeFocused: !!w.focused, isAgentWindow: windowsOf(d).includes(w.id), hostname, peers };
}

// ------------------------------------------------------------------ control domains: adoption

/**
 * A tab was created somewhere. If it was spawned by an agent's domain, make it part of that domain.
 * Returns how it was attributed, or null.
 */
async function adoptIfSpawned(tab) {
  const all = Object.values(await domains());
  if (!all.length || tab.id == null) return null;
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!win) return null;
  const now = Date.now();
  const recent = (d, ms) => now - (activity.get(d.id)?.at ?? 0) < ms;

  let owner = null;
  let via = null;
  if (tab.openerTabId != null) {
    const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    const od = opener ? await domainOfWindow(opener.windowId) : null;
    if (od && recent(od, OPENER_ATTRIBUTION_MS)) {
      owner = od;
      via = 'opener';
    }
  }
  const here = await domainOfWindow(tab.windowId);
  if (!via && here) {
    const byAgent = agentCreatedTabs.has(tab.id) || now < (creatingIn.get(tab.windowId) ?? 0);
    if (byAgent || here.control === 'human') {
      // Opened by the agent itself (agent.newTab), or by the user while they hold control:
      // it belongs to the domain, nothing to announce.
      if (tab.windowId === here.windowId) await addToGroup(here, [tab.id]);
      return null;
    }
    // Not spawned by the domain: e.g. a link clicked in another app that the browser routed to the
    // "last active" window, which happened to be an agent window. That tab is the USER's: evict it.
    await evictToUser(tab);
    return null;
  }
  // noopener popups have no opener: attribute popup windows that appear right after ONE agent's action.
  if (!via && win.type === 'popup') {
    const candidates = all.filter((d) => recent(d, NO_OPENER_ATTRIBUTION_MS));
    if (candidates.length === 1) {
      owner = candidates[0];
      via = 'timing';
    }
  }
  if (!via) return null;

  let kind = 'main';
  let windowId = tab.windowId;
  if (win.type === 'normal' && tab.windowId === owner.windowId) {
    await addToGroup(owner, [tab.id]);
  } else if (win.type === 'normal') {
    // The page opened a link and the browser put it into another window (the user's, or another
    // agent's): pull it into this agent's window and undo the tab switch over there.
    const [prevActive] = activeHistory.get(tab.windowId) || [];
    selfMoving.add(tab.id);
    await retryTabEdit(() => chrome.tabs.move(tab.id, { windowId: owner.windowId, index: -1 })).finally(() => selfMoving.delete(tab.id));
    await chrome.tabs.update(tab.id, { active: true });
    await addToGroup(owner, [tab.id]);
    if (prevActive != null && prevActive !== tab.id) await chrome.tabs.update(prevActive, { active: true }).catch(() => {});
    windowId = owner.windowId;
    via = via + '+moved';
  } else {
    // popup / app window: the window itself joins the domain (moving it would break window.opener).
    kind = 'popup';
    owner.popups = owner.popups || [];
    if (!owner.popups.includes(win.id)) {
      owner.popups.push(win.id);
      await commit();
    }
    freshPopups.set(win.id, Date.now());
    if (owner.control !== 'human' && win.focused) await chrome.windows.update(win.id, { focused: false }).catch(() => {});
  }
  emit('domain.adopted', { domain: owner.id, tabId: tab.id, windowId, kind, via, url: await settledUrl(tab) });
  return via;
}

/** At creation time a spawned tab often has no URL yet; wait briefly for it so the agent learns where it went. */
async function settledUrl(tab) {
  let url = tab.pendingUrl || tab.url || '';
  for (let i = 0; i < 10 && (!url || url === 'about:blank'); i++) {
    await new Promise((r) => setTimeout(r, 100));
    const t2 = await chrome.tabs.get(tab.id).catch(() => null);
    if (!t2) break;
    url = t2.pendingUrl || t2.url || '';
  }
  return url;
}

/** Tab edits right after creation can fail with "Tabs cannot be edited right now": retry briefly. */
async function retryTabEdit(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 20 || !/cannot be edited right now/i.test(String(e && e.message))) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * Move a tab that is not an agent's out of an agent window into the user's most recent window. The
 * browser is brought forward only if the user is in it already (e.g. Chrome focused the agent window
 * for a link they clicked, or they dragged the tab): never pull them out of another application.
 */
async function evictToUser(tab) {
  const domainWins = Object.values(await domains()).flatMap(windowsOf);
  const last = await chrome.windows.getLastFocused().catch(() => null);
  const userInChrome = !!(last && last.focused);
  const normals = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const candidates = normals.filter((w) => !domainWins.includes(w.id));
  const target = recentUserWindows.map((id) => candidates.find((w) => w.id === id)).find(Boolean) || candidates[0];
  if (target) {
    selfMoving.add(tab.id);
    await retryTabEdit(() => chrome.tabs.move(tab.id, { windowId: target.id, index: -1 })).finally(() => selfMoving.delete(tab.id));
    await chrome.tabs.update(tab.id, { active: true }); // within the user's window: no OS focus change
    if (userInChrome) await chrome.windows.update(target.id, { focused: true }).catch(() => {});
  } else {
    await chrome.windows.create({ tabId: tab.id, focused: userInChrome });
  }
}

chrome.tabs.onCreated.addListener((tab) => {
  void adoptIfSpawned(tab).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  agentCreatedTabs.delete(tabId);
  attached.delete(tabId);
});

// A user tab dragged INTO an agent window would silently become agent-controllable: send it back,
// unless the user holds control of that domain (then rearranging it is their call and is reported).
chrome.tabs.onAttached.addListener(async (tabId, { newWindowId }) => {
  if (selfMoving.has(tabId)) return;
  const d = Object.values(await domains()).find((x) => x.windowId === newWindowId);
  if (!d || d.control === 'human') return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) await evictToUser(tab);
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const [, cur] = activeHistory.get(windowId) || [];
  activeHistory.set(windowId, [cur, tabId]);
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const d = await domainOfWindow(windowId);
  if (!d) recentUserWindows = [windowId, ...recentUserWindows.filter((x) => x !== windowId)].slice(0, 10);
  // A freshly adopted popup grabbed focus while its agent is in control: give it back.
  const born = freshPopups.get(windowId);
  if (born != null && Date.now() - born < 3_000 && d && d.control !== 'human') {
    freshPopups.delete(windowId);
    await chrome.windows.update(windowId, { focused: false }).catch(() => {});
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  freshPopups.delete(windowId);
  creatingIn.delete(windowId);
  recentUserWindows = recentUserWindows.filter((x) => x !== windowId);
  activeHistory.delete(windowId);
  const all = await domains();
  for (const d of Object.values(all)) {
    if (d.windowId === windowId) {
      for (const id of d.popups || []) await chrome.windows.remove(id).catch(() => {});
      delete all[d.id];
      activity.delete(d.id);
      await withdrawQuestions((x) => x.domain === d.id);
      await commit();
      emit('agent.windowClosed', { domain: d.id });
      // Its control state goes with it: the next agent window starts under agent control.
      if (d.control === 'human') emit('control.changed', { domain: d.id, control: 'agent', by: 'window-closed', note: '', tabs: [] });
      return;
    }
    if ((d.popups || []).includes(windowId)) {
      d.popups = d.popups.filter((x) => x !== windowId);
      await commit();
      emit('domain.released', { domain: d.id, windowId });
      return;
    }
  }
});

// ------------------------------------------------------------------ control state: takeover / handback

async function setControl(d, control, { by = 'user', note = '' } = {}) {
  if (!d || d.windowId == null) return null;
  if ((d.control || 'agent') === control) return control;
  d.control = control;
  await commit();
  await styleGroup(d);
  const tabs = await listDomainTabs(d);
  for (const { tabId } of tabs) {
    if (!attached.has(tabId)) continue;
    await chrome.debugger.sendCommand({ tabId }, 'Page.setInterceptFileChooserDialog', { enabled: control === 'agent' }).catch(() => {});
  }
  const popups = d.popups || [];
  if (control === 'human') {
    // Bring the whole domain to the front; popups last so they end up on top (e.g. an OAuth window).
    for (const id of [d.windowId, ...popups]) await chrome.windows.update(id, { focused: true, state: 'normal' }).catch(() => {});
    await withdrawQuestions((x) => x.domain === d.id, ['handoffs']);
  } else {
    // Send the domain back behind the user's own windows.
    for (const id of [...popups, d.windowId]) await chrome.windows.update(id, { focused: false }).catch(() => {});
  }
  emit('control.changed', { domain: d.id, control, by, note, tabs: await listDomainTabs(d) });
  await updateBadge();
  return control;
}

/** Which agent a global gesture (shortcut) means: the agent window you are in, else the one that acted last. */
async function pickDomain() {
  const list = Object.values(await domains());
  if (list.length <= 1) return list[0] || null;
  const w = await chrome.windows.getLastFocused({ windowTypes: ['normal', 'popup'] }).catch(() => null);
  const inIt = w && w.focused ? await domainOfWindow(w.id) : null;
  if (inIt) return inIt;
  const human = list.filter((d) => d.control === 'human');
  if (human.length === 1) return human[0];
  return list.sort((a, b) => (activity.get(b.id)?.at ?? 0) - (activity.get(a.id)?.at ?? 0))[0];
}

async function toggleControl(note = '', domainId) {
  const d = domainId ? (await domains())[domainId] : await pickDomain();
  if (!d) return null;
  return setControl(d, d.control === 'human' ? 'agent' : 'human', { by: 'user', note });
}

/** The agent asks the human to take over (captcha, login, file upload, payment ...). */
async function handoffRequest(d, { id, reason }) {
  await locked(async () => {
    const { handoffs = [] } = await chrome.storage.session.get('handoffs');
    handoffs.push({ id, reason: String(reason || ''), domain: d.id, label: d.label, createdAt: Date.now() });
    await chrome.storage.session.set({ handoffs });
  });
  await updateBadge();
  try {
    await chrome.notifications.create(HANDOFF_PREFIX + id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: t('handoffTitle'),
      message: String(reason || ''),
      contextMessage: d.label,
      buttons: [{ title: t('takeOver') }, { title: t('later') }],
      requireInteraction: true,
      priority: 2,
    });
  } catch {
    /* the popup lists it */
  }
  return { shown: true };
}

function dismissHandoff(id) {
  return locked(async () => {
    const { handoffs = [] } = await chrome.storage.session.get('handoffs');
    const h = handoffs.find((x) => x.id === id);
    await chrome.storage.session.set({ handoffs: handoffs.filter((x) => x.id !== id) });
    chrome.notifications.clear(HANDOFF_PREFIX + id).catch(() => {});
    await updateBadge();
    return h || null;
  });
}

async function acceptHandoff(id) {
  const h = await dismissHandoff(id);
  const d = h ? (await domains())[h.domain] : null;
  return d ? setControl(d, 'human', { by: 'handoff-request' }) : null;
}

/** Withdraw open confirmations / handoff requests matching a filter (prompts can no longer approve anything). */
function withdrawQuestions(match, kinds = ['pending', 'handoffs']) {
  return locked(() => withdrawNow(match, kinds));
}

async function withdrawNow(match, kinds) {
  const s = await chrome.storage.session.get(kinds);
  const update = {};
  for (const k of kinds) {
    const list = s[k] || [];
    for (const x of list.filter(match)) {
      chrome.notifications.clear((k === 'pending' ? CONFIRM_PREFIX : HANDOFF_PREFIX) + x.id).catch(() => {});
      if (k === 'pending') emit('confirm.result', { id: x.id, approved: false, domain: x.domain });
    }
    update[k] = list.filter((x) => !match(x));
  }
  await chrome.storage.session.set(update);
  await updateBadge();
}

// ------------------------------------------------------------------ confirmations

async function pendingList() {
  const { pending = [] } = await chrome.storage.session.get('pending');
  return pending;
}

async function savePending(list) {
  await chrome.storage.session.set({ pending: list });
  await updateBadge();
}

function formatConfirm(req) {
  const verb = t(`action_${req.action}`) || req.action;
  const lines = [`${verb} ${req.target || ''}`.trim()];
  if (req.reason) lines.push(`${t('reasonLabel')}: ${req.reason}`);
  const host = hostOf(req.url) || req.url || '';
  return { message: lines.join('\n'), context: `${req.label} · ${host} · ${req.why}` };
}

async function confirmRequest(d, p) {
  const req = { id: p.id, action: p.action, target: p.target, url: p.url, reason: p.reason, why: p.why, domain: d.id, label: d.label };
  await locked(async () => {
    const list = await pendingList();
    list.push({ ...req, createdAt: Date.now() });
    await savePending(list);
  });
  const { message, context } = formatConfirm(req);
  try {
    await chrome.notifications.create(CONFIRM_PREFIX + req.id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: t('confirmTitle'),
      message,
      contextMessage: context,
      buttons: [{ title: t('allow') }, { title: t('deny') }],
      requireInteraction: true,
      priority: 2,
    });
  } catch {
    /* notifications disabled: the popup (red badge) still lists the request */
  }
  return { shown: true };
}

function respond(id, approved) {
  return locked(async () => {
    const list = await pendingList();
    const idx = list.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    const [req] = list.splice(idx, 1);
    await savePending(list);
    chrome.notifications.clear(CONFIRM_PREFIX + id).catch(() => {});
    emit('confirm.result', { id, approved: !!approved, domain: req.domain });
    return true;
  });
}

/** An agent withdraws one of ITS OWN questions (timed out / aborted). */
function confirmCancel(id, domain) {
  return locked(async () => {
    const list = await pendingList();
    if (!list.some((x) => x.id === id && x.domain === domain)) return false;
    await savePending(list.filter((x) => x.id !== id));
    chrome.notifications.clear(CONFIRM_PREFIX + id).catch(() => {});
    return true;
  });
}

// ------------------------------------------------------------------ listeners (registered synchronously)

chrome.notifications.onButtonClicked.addListener((nid, index) => {
  if (nid.startsWith(CONFIRM_PREFIX)) void respond(nid.slice(CONFIRM_PREFIX.length), index === 0);
  if (nid.startsWith(HANDOFF_PREFIX)) {
    const id = nid.slice(HANDOFF_PREFIX.length);
    void (index === 0 ? acceptHandoff(id) : dismissHandoff(id));
  }
});

chrome.notifications.onClosed.addListener((nid, byUser) => {
  if (!byUser) return;
  if (nid.startsWith(CONFIRM_PREFIX)) void respond(nid.slice(CONFIRM_PREFIX.length), false);
  if (nid.startsWith(HANDOFF_PREFIX)) void dismissHandoff(nid.slice(HANDOFF_PREFIX.length));
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null || !FORWARDED_EVENTS.has(method)) return;
  void chrome.tabs
    .get(source.tabId)
    .then((tab) => domainOfWindow(tab.windowId))
    .then((d) => d && emit('cdp.event', { domain: d.id, tabId: source.tabId, method, params }))
    .catch(() => {});
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  attached.delete(source.tabId);
  void chrome.tabs
    .get(source.tabId)
    .then((tab) => domainOfWindow(tab.windowId))
    .then((d) => d && emit('cdp.detached', { domain: d.id, tabId: source.tabId, reason }))
    .catch(() => {});
  if (reason === 'canceled_by_user') {
    // The user clicked "Cancel" on the browser's debugging bar: treat it as a stop button for everyone.
    void chrome.storage.local.set({ paused: true });
    emit('user.revoked', {});
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-control') void toggleControl();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.port || changes.token) reconnect();
  if (changes.paused) {
    void updateBadge();
    if (changes.paused.newValue) void detachAll();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg && msg.type) {
      case 'confirm.respond':
        return respond(msg.id, msg.approved);
      case 'control.set': {
        const d = (await domains())[msg.domain];
        return setControl(d, msg.control === 'human' ? 'human' : 'agent', { by: 'user', note: String(msg.note || '') });
      }
      case 'handoff.dismiss':
        return dismissHandoff(msg.id);
      case 'handoff.accept':
        return acceptHandoff(msg.id);
      case 'reconnect':
        reconnect();
        return true;
      case 'showAgentWindow': {
        const d = (await domains())[msg.domain];
        if (d && d.windowId != null) await chrome.windows.update(d.windowId, { focused: true, state: 'normal' });
        return !!d;
      }
      default:
        return null;
    }
  })().then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true; // async response
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'sidelane-keepalive') void connect();
});

chrome.runtime.onInstalled.addListener(() => void connect());
chrome.runtime.onStartup.addListener(() => void connect());

// Wake up at least every 30 s to reconnect if the server started while we slept.
chrome.alarms.create('sidelane-keepalive', { periodInMinutes: 0.5 });

// While running: reconnect quickly when disconnected, ping when connected
// (WebSocket traffic keeps an MV3 service worker alive, Chrome 116+).
setInterval(() => {
  if (!(ws && authed)) void connect();
}, 3_000);
setInterval(() => {
  if (ws && authed) send({ type: 'ping' });
}, PING_MS);

// Debug / test hook (visible only to the extension itself). `domain` defaults to the only / picked one.
const pick = async (id) => (id ? (await domains())[id] : await pickDomain());
globalThis.sidelane = {
  respond,
  pendingList,
  connect,
  reconnect,
  settings,
  domains: async () => Object.values(await domains()),
  setControl: async (control, opts, id) => setControl(await pick(id), control, opts),
  toggleControl,
  getControl: async (id) => (await pick(id))?.control ?? 'agent',
  handoffs: async () => (await chrome.storage.session.get('handoffs')).handoffs || [],
  acceptHandoff,
};

void connect();
void updateBadge();
