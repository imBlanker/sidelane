// Sidelane extension service worker.
//
// Connects to the local Sidelane MCP server (ws://127.0.0.1:<port>/sidelane),
// and executes its requests inside THIS browser profile.
//
// CONTROL DOMAIN — everything the agent may touch:
//   - the agent window (tab group "Sidelane"), created unfocused
//   - any tab or popup window spawned from a domain tab (opener lineage: target=_blank links,
//     window.open popups such as OAuth/payment windows), adopted automatically;
//     a spawned tab that lands in one of the user's windows is pulled into the agent window
//   - nothing else: the user's own tabs are never controllable
//
// CONTROL STATE — one switch for the whole domain:
//   agent: the agent acts, the domain stays in the background, native file pickers are intercepted
//   human: the agent is blocked (it waits), the domain comes to the front, the page behaves normally
//   Toggle: extension popup, keyboard shortcut (default Alt+Shift+S, can be made global in
//   chrome://extensions/shortcuts), or the "take over" button of an agent's handoff request.
//
// Protocol: see src/protocol.ts in the repository.

const DEFAULT_PORT = 47821;
const WS_PATH = '/sidelane';
const PROTOCOL = 1;
const PING_MS = 20_000;
const CONFIRM_PREFIX = 'sidelane-confirm:';
const HANDOFF_PREFIX = 'sidelane-handoff:';
/**
 * Attribution windows. Browsers only let a page open tabs/windows during "transient user activation"
 * (about 5 s after a real input), so a tab spawned by a domain page appears shortly after an agent input.
 * - with an opener tab in the domain: within OPENER_ATTRIBUTION_MS
 * - without any opener (noopener popups): only popup-type windows, within NO_OPENER_ATTRIBUTION_MS
 * openerTabId alone is NOT proof: the browser also sets it for tabs created "next to" the active tab.
 */
const OPENER_ATTRIBUTION_MS = 5_000;
const NO_OPENER_ATTRIBUTION_MS = 2_000;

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
let lastAgentInputAt = 0;
/** windowId -> [previous active tabId, current active tabId] (to undo tab activations in the user's windows). */
const activeHistory = new Map();
/** [previous focused windowId, current focused windowId] */
let focusHistory = [chrome.windows.WINDOW_ID_NONE, chrome.windows.WINDOW_ID_NONE];
/** popup windowId -> adoption time (to undo the focus grab that follows window creation). */
const freshPopups = new Map();
/** Tabs the extension itself creates for the agent (they belong in the agent window). */
const agentCreatedTabs = new Set();
let agentCreatingUntil = 0;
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

async function getControl() {
  const { control } = await chrome.storage.session.get('control');
  return control === 'human' ? 'human' : 'agent';
}

async function getAgentWindowId() {
  const { agentWindowId } = await chrome.storage.session.get('agentWindowId');
  if (agentWindowId == null) return null;
  try {
    await chrome.windows.get(agentWindowId);
    return agentWindowId;
  } catch {
    await chrome.storage.session.remove(['agentWindowId', 'agentGroupId']);
    return null;
  }
}

async function getPopupWindowIds() {
  const { popupWindowIds = [] } = await chrome.storage.session.get('popupWindowIds');
  return popupWindowIds;
}

/** All windows of the control domain: [agent window, ...adopted popups]. */
async function domainWindowIds() {
  const wid = await getAgentWindowId();
  if (wid == null) return [];
  return [wid, ...(await getPopupWindowIds())];
}

async function updateBadge() {
  const [{ pending = [], handoffs = [], conn, control }, { paused }] = await Promise.all([
    chrome.storage.session.get(['pending', 'handoffs', 'conn', 'control']),
    chrome.storage.local.get('paused'),
  ]);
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
  } else if (control === 'human') {
    text = 'YOU';
    color = '#ea580c';
    title = t('controlHuman');
  } else if (conn?.status === 'connected') {
    text = 'ON';
    color = '#16a34a';
    title = t('statusConnected');
  } else if (conn?.status === 'unauthorized') {
    text = '!';
    color = '#d97706';
    title = t('statusUnauthorized');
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
      void setConn(ev.code === 4001 ? 'unauthorized' : 'disconnected', ev.reason || '');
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
  const [{ paused }, control] = await Promise.all([settings(), getControl()]);
  if (paused && !ALLOWED_WHILE_PAUSED.has(method)) {
    throw new Error('Sidelane is paused by the user (extension popup). Ask the user to resume it.');
  }
  if (control === 'human' && !ALLOWED_WHILE_HUMAN.has(method)) {
    throw new Error(HUMAN_CONTROL_MSG);
  }
  switch (method) {
    case 'ext.status':
      return {
        version: chrome.runtime.getManifest().version,
        paused,
        control,
        agentWindowId: await getAgentWindowId(),
        popupWindowIds: await getPopupWindowIds(),
      };
    case 'agent.ensureWindow':
      return ensureWindow(p);
    case 'agent.tabs':
      return listDomainTabs();
    case 'agent.newTab':
      return newTab(p);
    case 'agent.selectTab':
      await assertDomainTab(p.tabId);
      await chrome.tabs.update(p.tabId, { active: true }); // does not focus the window
      return true;
    case 'agent.closeTab':
      await assertDomainTab(p.tabId);
      await chrome.tabs.remove(p.tabId);
      return true;
    case 'agent.closeWindow':
      return closeDomain();
    case 'cdp':
      return cdp(p);
    case 'user.focus':
      return userFocus();
    case 'confirm.request':
      return confirmRequest(p);
    case 'confirm.cancel':
      return confirmCancel(p.id);
    case 'control.request':
      return handoffRequest(p);
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

async function ensureWindow() {
  const existing = await getAgentWindowId();
  if (existing != null) {
    const tabs = await chrome.tabs.query({ windowId: existing });
    const active = tabs.find((x) => x.active) || tabs[0];
    return { windowId: existing, tabId: active.id, created: false };
  }
  // focused:false => the window opens inactive; the user's keyboard focus stays where it is.
  agentCreatingUntil = Date.now() + 2_000;
  const win = await chrome.windows.create({ url: 'about:blank', focused: false, type: 'normal', width: 1280, height: 900 });
  agentCreatedTabs.add(win.tabs[0].id);
  await chrome.storage.session.set({ agentWindowId: win.id, popupWindowIds: [] });
  const tabId = win.tabs[0].id;
  await addToGroup(win.id, [tabId]);
  return { windowId: win.id, tabId, created: true };
}

async function addToGroup(windowId, tabIds) {
  try {
    const { agentGroupId } = await chrome.storage.session.get('agentGroupId');
    let groupId;
    if (agentGroupId != null) {
      try {
        const g = await chrome.tabGroups.get(agentGroupId);
        if (g.windowId === windowId) groupId = agentGroupId;
      } catch {
        /* group gone */
      }
    }
    groupId = await chrome.tabs.group(groupId != null ? { groupId, tabIds } : { tabIds, createProperties: { windowId } });
    await chrome.storage.session.set({ agentGroupId: groupId });
    await styleGroup(await getControl());
  } catch {
    /* tab groups unsupported in this browser: the window itself is the marker */
  }
}

async function styleGroup(control) {
  const { agentGroupId } = await chrome.storage.session.get('agentGroupId');
  if (agentGroupId == null) return;
  await chrome.tabGroups
    .update(agentGroupId, control === 'human' ? { title: t('groupTitleHuman'), color: 'orange' } : { title: t('groupTitle'), color: 'purple' })
    .catch(() => {});
}

async function listDomainTabs() {
  const wid = await getAgentWindowId();
  if (wid == null) return [];
  const out = [];
  for (const windowId of await domainWindowIds()) {
    const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
    for (const x of tabs) {
      out.push({
        tabId: x.id,
        url: x.url || x.pendingUrl || '',
        title: x.title || '',
        active: !!x.active,
        windowId,
        kind: windowId === wid ? 'main' : 'popup',
      });
    }
  }
  return out;
}

async function newTab({ url }) {
  const { windowId } = await ensureWindow();
  const safe = isAllowedUrl(url) ? url : 'about:blank';
  agentCreatingUntil = Date.now() + 2_000;
  const tab = await chrome.tabs.create({ windowId, url: safe, active: false });
  agentCreatedTabs.add(tab.id);
  await chrome.tabs.update(tab.id, { active: true }); // documented not to focus the window
  await addToGroup(windowId, [tab.id]);
  return { tabId: tab.id, url: safe, title: '', active: true, windowId, kind: 'main' };
}

async function closeDomain() {
  for (const id of await getPopupWindowIds()) await chrome.windows.remove(id).catch(() => {});
  const wid = await getAgentWindowId();
  if (wid != null) await chrome.windows.remove(wid).catch(() => {});
  await chrome.storage.session.remove(['agentWindowId', 'agentGroupId', 'popupWindowIds']);
  return true;
}

async function assertDomainTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`Tab ${tabId} does not exist`);
  }
  if (!(await domainWindowIds()).includes(tab.windowId)) {
    throw new Error('Refused: that tab is not in the Sidelane agent window');
  }
  return tab;
}

function isAllowedUrl(url) {
  return typeof url === 'string' && (/^https?:\/\//i.test(url) || url === 'about:blank');
}

async function ensureAttached(tabId) {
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
  await send('Page.setInterceptFileChooserDialog', { enabled: (await getControl()) === 'agent' });
}

async function cdp({ tabId, method, params }) {
  if (!CDP_ALLOWED.has(method)) throw new Error(`DevTools method not allowed by Sidelane: ${method}`);
  if (method === 'Page.navigate' && !isAllowedUrl(params && params.url)) {
    throw new Error('Refused: only http(s) URLs can be opened');
  }
  await assertDomainTab(tabId);
  await ensureAttached(tabId);
  if (method.startsWith('Input.') || method === 'Page.navigate') lastAgentInputAt = Date.now();
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

async function detachAll() {
  const targets = await chrome.debugger.getTargets();
  const domain = await domainWindowIds();
  for (const target of targets) {
    if (!target.attached || target.tabId == null) continue;
    if (!attached.has(target.tabId)) {
      const tab = await chrome.tabs.get(target.tabId).catch(() => null);
      if (!tab || !domain.includes(tab.windowId)) continue;
    }
    await chrome.debugger.detach({ tabId: target.tabId }).catch(() => {});
  }
  attached.clear();
}

async function userFocus() {
  const wid = await getAgentWindowId();
  const domain = await domainWindowIds();
  let w;
  try {
    w = await chrome.windows.getLastFocused({ populate: true, windowTypes: ['normal', 'popup'] });
  } catch {
    return { chromeFocused: false };
  }
  const active = (w.tabs || []).find((x) => x.active);
  let hostname = null;
  try {
    hostname = active && active.url ? new URL(active.url).hostname : null;
  } catch {
    hostname = null;
  }
  // Only the hostname leaves the browser — never full URLs of the user's tabs.
  return { chromeFocused: !!w.focused, isAgentWindow: wid != null && domain.includes(w.id), hostname };
}

// ------------------------------------------------------------------ control domain: adoption

/**
 * A tab was created somewhere. If it was spawned by the agent's domain, make it part of the domain.
 * Returns how it was attributed, or null.
 */
async function adoptIfSpawned(tab) {
  const wid = await getAgentWindowId();
  if (wid == null || tab.id == null) return null;
  const domain = await domainWindowIds();
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!win) return null;

  const sinceInput = Date.now() - lastAgentInputAt;
  let via = null;
  if (tab.openerTabId != null && sinceInput < OPENER_ATTRIBUTION_MS) {
    const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    if (opener && domain.includes(opener.windowId)) via = 'opener';
  }
  if (!via && domain.includes(tab.windowId)) {
    const byAgent = agentCreatedTabs.has(tab.id) || Date.now() < agentCreatingUntil;
    if (byAgent || (await getControl()) === 'human') {
      // Opened by the agent itself (agent.newTab), or by the user while they hold control:
      // it belongs to the domain, nothing to announce.
      if (tab.windowId === wid) await addToGroup(wid, [tab.id]);
      return null;
    }
    // Not spawned by the domain: e.g. a link clicked in another app that the browser routed to the
    // "last active" window, which happened to be the agent window. That tab is the USER's: evict it.
    await evictToUser(tab);
    return null;
  }
  // noopener popups have no opener: attribute popup windows that appear right after an agent action.
  if (!via && win.type === 'popup' && sinceInput < NO_OPENER_ATTRIBUTION_MS) via = 'timing';
  if (!via) return null;

  const control = await getControl();
  let kind = 'main';
  let windowId = tab.windowId;
  if (win.type === 'normal' && tab.windowId === wid) {
    await addToGroup(wid, [tab.id]);
  } else if (win.type === 'normal') {
    // A domain popup opened a link and the browser put it into one of the USER's windows:
    // pull it into the agent window and undo the tab switch in the user's window.
    const [prevActive] = activeHistory.get(tab.windowId) || [];
    selfMoving.add(tab.id);
    await retryTabEdit(() => chrome.tabs.move(tab.id, { windowId: wid, index: -1 })).finally(() => selfMoving.delete(tab.id));
    await chrome.tabs.update(tab.id, { active: true });
    await addToGroup(wid, [tab.id]);
    if (prevActive != null && prevActive !== tab.id) await chrome.tabs.update(prevActive, { active: true }).catch(() => {});
    windowId = wid;
    via = via + '+moved';
  } else {
    // popup / app window: the window itself joins the domain (moving it would break window.opener).
    kind = 'popup';
    const popups = await getPopupWindowIds();
    if (!popups.includes(win.id)) await chrome.storage.session.set({ popupWindowIds: [...popups, win.id] });
    freshPopups.set(win.id, Date.now());
    if (control === 'agent' && win.focused) await chrome.windows.update(win.id, { focused: false }).catch(() => {});
  }
  emit('domain.adopted', { tabId: tab.id, windowId, kind, via, url: await settledUrl(tab) });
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

/** Move a tab that is not the agent's out of the agent window into the user's most recent window. */
async function evictToUser(tab) {
  const domain = await domainWindowIds();
  const normals = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const candidates = normals.filter((w) => !domain.includes(w.id));
  const target = recentUserWindows.map((id) => candidates.find((w) => w.id === id)).find(Boolean) || candidates[0];
  if (target) {
    selfMoving.add(tab.id);
    await retryTabEdit(() => chrome.tabs.move(tab.id, { windowId: target.id, index: -1 })).finally(() => selfMoving.delete(tab.id));
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(target.id, { focused: true }).catch(() => {});
  } else {
    await chrome.windows.create({ tabId: tab.id, focused: true });
  }
  emit('domain.evicted', { tabId: tab.id });
}

chrome.tabs.onCreated.addListener((tab) => {
  void adoptIfSpawned(tab).catch((e) => emit('domain.error', { tabId: tab.id, error: String(e && e.message) }));
});

chrome.tabs.onRemoved.addListener((tabId) => agentCreatedTabs.delete(tabId));

// A user tab dragged INTO the agent window would silently become agent-controllable: send it back,
// unless the user holds control (then rearranging the domain is their call and is reported on handback).
chrome.tabs.onAttached.addListener(async (tabId, { newWindowId }) => {
  if (selfMoving.has(tabId)) return;
  const wid = await getAgentWindowId();
  if (wid == null || newWindowId !== wid || (await getControl()) === 'human') return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) await evictToUser(tab);
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const [, cur] = activeHistory.get(windowId) || [];
  activeHistory.set(windowId, [cur, tabId]);
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  focusHistory = [focusHistory[1], windowId];
  if (windowId !== chrome.windows.WINDOW_ID_NONE && !(await domainWindowIds()).includes(windowId)) {
    recentUserWindows = [windowId, ...recentUserWindows.filter((x) => x !== windowId)].slice(0, 10);
  }
  // A freshly adopted popup grabbed focus while the agent is in control: give it back.
  const born = freshPopups.get(windowId);
  if (born != null && Date.now() - born < 3_000 && (await getControl()) === 'agent') {
    freshPopups.delete(windowId);
    await chrome.windows.update(windowId, { focused: false }).catch(() => {});
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  freshPopups.delete(windowId);
  recentUserWindows = recentUserWindows.filter((x) => x !== windowId);
  activeHistory.delete(windowId);
  const { agentWindowId } = await chrome.storage.session.get('agentWindowId');
  if (agentWindowId === windowId) {
    for (const id of await getPopupWindowIds()) await chrome.windows.remove(id).catch(() => {});
    await chrome.storage.session.remove(['agentWindowId', 'agentGroupId', 'popupWindowIds']);
    attached.clear();
    emit('agent.windowClosed', {});
    if ((await getControl()) === 'human') await setControl('agent', { by: 'window-closed' });
    return;
  }
  const popups = await getPopupWindowIds();
  if (popups.includes(windowId)) {
    await chrome.storage.session.set({ popupWindowIds: popups.filter((x) => x !== windowId) });
    emit('domain.released', { windowId });
  }
});

// ------------------------------------------------------------------ control state: takeover / handback

async function setControl(control, { by = 'user', note = '' } = {}) {
  if ((await getControl()) === control) return control;
  await chrome.storage.session.set({ control });
  await styleGroup(control);
  for (const tabId of attached) {
    await chrome.debugger
      .sendCommand({ tabId }, 'Page.setInterceptFileChooserDialog', { enabled: control === 'agent' })
      .catch(() => {});
  }
  const wid = await getAgentWindowId();
  const popups = await getPopupWindowIds();
  if (control === 'human') {
    // Bring the whole domain to the front; popups last so they end up on top (e.g. an OAuth window).
    for (const id of [wid, ...popups]) {
      if (id != null) await chrome.windows.update(id, { focused: true, state: 'normal' }).catch(() => {});
    }
    await chrome.storage.session.set({ handoffs: [] });
    for (const n of await chrome.notifications.getAll().then(Object.keys).catch(() => [])) {
      if (n.startsWith(HANDOFF_PREFIX)) chrome.notifications.clear(n).catch(() => {});
    }
  } else {
    // Send the domain back behind the user's own windows.
    for (const id of [...popups, wid]) {
      if (id != null) await chrome.windows.update(id, { focused: false }).catch(() => {});
    }
  }
  emit('control.changed', { control, by, note, tabs: await listDomainTabs() });
  await updateBadge();
  return control;
}

async function toggleControl(note = '') {
  const c = await getControl();
  return setControl(c === 'human' ? 'agent' : 'human', { by: 'user', note });
}

/** The agent asks the human to take over (captcha, login, file upload, payment ...). */
async function handoffRequest({ id, reason }) {
  const { handoffs = [] } = await chrome.storage.session.get('handoffs');
  handoffs.push({ id, reason: String(reason || ''), createdAt: Date.now() });
  await chrome.storage.session.set({ handoffs });
  await updateBadge();
  try {
    await chrome.notifications.create(HANDOFF_PREFIX + id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: t('handoffTitle'),
      message: String(reason || ''),
      buttons: [{ title: t('takeOver') }, { title: t('later') }],
      requireInteraction: true,
      priority: 2,
    });
  } catch {
    /* the popup lists it */
  }
  return { shown: true };
}

async function dismissHandoff(id) {
  const { handoffs = [] } = await chrome.storage.session.get('handoffs');
  await chrome.storage.session.set({ handoffs: handoffs.filter((x) => x.id !== id) });
  chrome.notifications.clear(HANDOFF_PREFIX + id).catch(() => {});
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
  let host = '';
  try {
    host = new URL(req.url).hostname;
  } catch {
    host = req.url || '';
  }
  return { message: lines.join('\n'), context: `${host} · ${req.why}` };
}

async function confirmRequest(req) {
  const list = await pendingList();
  list.push({ ...req, createdAt: Date.now() });
  await savePending(list);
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

async function respond(id, approved) {
  const list = await pendingList();
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) return false;
  list.splice(idx, 1);
  await savePending(list);
  chrome.notifications.clear(CONFIRM_PREFIX + id).catch(() => {});
  emit('confirm.result', { id, approved: !!approved });
  return true;
}

async function confirmCancel(id) {
  const list = await pendingList();
  await savePending(list.filter((x) => x.id !== id));
  chrome.notifications.clear(CONFIRM_PREFIX + id).catch(() => {});
  return true;
}

// ------------------------------------------------------------------ listeners (registered synchronously)

chrome.notifications.onButtonClicked.addListener((nid, index) => {
  if (nid.startsWith(CONFIRM_PREFIX)) void respond(nid.slice(CONFIRM_PREFIX.length), index === 0);
  if (nid.startsWith(HANDOFF_PREFIX)) {
    const id = nid.slice(HANDOFF_PREFIX.length);
    void dismissHandoff(id).then(() => (index === 0 ? setControl('human', { by: 'handoff-request' }) : null));
  }
});

chrome.notifications.onClosed.addListener((nid, byUser) => {
  if (!byUser) return;
  if (nid.startsWith(CONFIRM_PREFIX)) void respond(nid.slice(CONFIRM_PREFIX.length), false);
  if (nid.startsWith(HANDOFF_PREFIX)) void dismissHandoff(nid.slice(HANDOFF_PREFIX.length));
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId != null && FORWARDED_EVENTS.has(method)) emit('cdp.event', { tabId: source.tabId, method, params });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  attached.delete(source.tabId);
  emit('cdp.detached', { tabId: source.tabId, reason });
  if (reason === 'canceled_by_user') {
    // The user clicked "Cancel" on the browser's debugging bar: treat it as a stop button.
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
      case 'control.set':
        return setControl(msg.control === 'human' ? 'human' : 'agent', { by: 'user', note: String(msg.note || '') });
      case 'handoff.dismiss':
        return dismissHandoff(msg.id);
      case 'reconnect':
        reconnect();
        return true;
      case 'showAgentWindow': {
        const wid = await getAgentWindowId();
        if (wid != null) await chrome.windows.update(wid, { focused: true, state: 'normal' });
        return wid != null;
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

// Debug / test hook (visible only to the extension itself).
globalThis.sidelane = {
  respond,
  pendingList,
  connect,
  reconnect,
  settings,
  setControl,
  toggleControl,
  getControl,
  handoffs: async () => (await chrome.storage.session.get('handoffs')).handoffs || [],
  acceptHandoff: async (id) => {
    await dismissHandoff(id);
    return setControl('human', { by: 'handoff-request' });
  },
};

void connect();
void updateBadge();
