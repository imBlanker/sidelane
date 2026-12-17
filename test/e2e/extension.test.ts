/**
 * End-to-end: real Chromium + the real extension + the real bridge/session.
 * The browser runs headless (new headless supports extensions), so OS focus
 * behaviour is NOT covered here — see docs for the manual focus checklist.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type BrowserContext, type Worker } from 'playwright';
import { Bridge } from '../../src/bridge.js';
import { ScopedBridge } from '../../src/browser/scoped.js';
import { BrowserSession } from '../../src/browser/session.js';
import { mergePolicy } from '../../src/policy/policy.js';

const EXT = resolve(__dirname, '../../extension');
const TOKEN = 'e2e-token-0123456789abcdef';

const FORM = `<!doctype html><meta charset="utf-8"><title>Form</title>
<h1>Order form</h1>
<label>Name <input id="name"></label>
<label>Password <input id="pw" type="password"></label>
<select id="size" aria-label="Size"><option>S</option><option>M</option></select>
<button id="save" onclick="out.textContent='Saved: '+document.getElementById('name').value+' / '+size.value">Save</button>
<div onclick="out.textContent='fake clicked'" style="cursor:pointer">Fake button</div>
<button onclick="out.textContent='ORDER PLACED'">提交订单</button>
<button onclick="overlay.style.display='block'">Show overlay</button>
<button onclick="alert('hello from page')">Alert</button>
<p id="out"></p>
<a href="/whoami">Who am I</a>
<a href="/whoami" target="_blank">Who am I in a new tab</a>
<button onclick="window.open('/popup', 'auth', 'width=420,height=520')">Open login popup</button>
<button onclick="window.open('/popup', '_blank', 'noopener,popup,width=420,height=520')">Open noopener popup</button>
<input type="file" aria-label="Upload file">
<div id="overlay" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.3)"></div>`;

const GESTURES = `<!doctype html><meta charset="utf-8"><title>Gestures</title>
<style>body{margin:0;font:16px sans-serif} #h{width:300px;height:50px;overflow-x:scroll;white-space:nowrap}
#l{width:200px;height:120px;overflow-y:scroll} #c{width:300px;height:80px;background:#eef;touch-action:none}
#m{display:none;position:absolute;left:120px;background:#ffd} #hv:hover + #m{display:block} #k{width:300px;height:30px;background:#ddd;position:relative}
#knob{position:absolute;left:0;top:0;width:30px;height:30px;background:#333}</style>
<div id="h" aria-label="strip"><span style="display:inline-block;width:1500px">wide</span></div>
<div id="l" aria-label="list">${Array.from({ length: 40 }, (_, i) => `<div>row ${i}</div>`).join('')}</div>
<div id="c" aria-label="carousel">touch only</div>
<button id="hv">hover me</button><div id="m">hover menu</div>
<div id="k" aria-label="track"><div id="knob" role="slider" aria-label="volume" aria-valuenow="0"></div></div>
<div aria-label="captcha"><div role="slider" aria-label="拖动滑块完成验证">slide</div></div>
<p id="o"></p>
<div style="height:2000px"></div>
<script>
var s={tm:0,pz:1,pw:0,md:0,mm:0,mu:0};
addEventListener('mousedown',function(){s.md++},true);addEventListener('mousemove',function(e){if(e.buttons)s.mm++},true);addEventListener('mouseup',function(){s.mu++},true);
addEventListener('wheel',function(e){if(e.ctrlKey){s.pw++;e.preventDefault();}},{passive:false});
c.addEventListener('touchmove',function(){s.tm++},{passive:true});
visualViewport.addEventListener('resize',function(){s.pz=visualViewport.scale});
var drag=null;knob.addEventListener('mousedown',function(e){drag=e.clientX-knob.offsetLeft});
addEventListener('mousemove',function(e){if(drag!==null){knob.style.left=Math.max(0,Math.min(270,e.clientX-drag))+'px'}});
addEventListener('mouseup',function(){drag=null});
setInterval(function(){o.textContent='hx='+Math.round(h.scrollLeft)+' ly='+Math.round(l.scrollTop)+' tm='+s.tm+' pz='+s.pz.toFixed(1)+' pw='+s.pw+' knob='+parseInt(knob.style.left||0)+' md='+s.md+' mm='+s.mm+' mu='+s.mu+' sy='+Math.round(scrollY)},100);
</script>`;
function startSite(): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const cookie = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (url.pathname === '/login') {
      res.setHeader('set-cookie', `sid=${url.searchParams.get('u')}; HttpOnly; Path=/; SameSite=Lax`);
      res.end('<title>Login</title><p>logged in</p>');
    } else if (url.pathname === '/whoami') {
      res.end(`<title>Who</title><p>Signed in as: ${cookie ?? 'nobody'}</p>`);
    } else if (url.pathname === '/gestures') {
      res.end(GESTURES);
    } else if (url.pathname === '/form') {
      res.end(FORM);
    } else if (url.pathname === '/popup') {
      res.end(`<title>Popup</title><h1>Authorize?</h1>
<button onclick="if (window.opener) window.opener.document.getElementById('out').textContent = 'popup says hi'; window.close()">Authorize</button>`);
    } else {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

function refFor(snapshot: string, pattern: RegExp): string {
  const line = snapshot.split('\n').find((l) => pattern.test(l));
  const m = line && /\[ref=(e\d+)\]/.exec(line);
  if (!m) throw new Error(`no ref for ${pattern} in:\n${snapshot}`);
  return m[1];
}

describe('Sidelane end-to-end (real Chromium + extension)', () => {
  let site: Server;
  let base: string;
  let bridge: Bridge;
  /** Agent A's view of the extension (what the shared service gives each agent session). */
  let agent: ScopedBridge;
  let session: BrowserSession;
  const POLICY = mergePolicy({ conflict: { mode: 'ignore' }, confirm: { timeoutMs: 20_000 } });
  let context: BrowserContext;
  let sw: Worker;
  let profile: string;
  const domainErrors: unknown[] = [];

  beforeAll(async () => {
    site = await startSite();
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    bridge = new Bridge({ port: 0, token: TOKEN });
    await bridge.start();
    bridge.on('event', (name, data) => {
      if (name === 'domain.error') domainErrors.push(data);
    });
    // Headless "user" tabs share 127.0.0.1 with the agent, so conflict pausing is unit-tested instead.
    agent = new ScopedBridge(bridge, 'agent-A', 'Agent A');
    session = new BrowserSession(agent, POLICY);

    profile = mkdtempSync(join(tmpdir(), 'sidelane-e2e-'));
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      headless: true,
      args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
    });
    // Playwright auto-dismisses JS dialogs on pages without a 'dialog' listener; a real browser
    // does not. Register no-op listeners so dialogs behave like in a normal browser.
    context.on('page', (p) => p.on('dialog', () => {}));
    for (const p of context.pages()) p.on('dialog', () => {});
    sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await sw.evaluate(({ port, token }) => chrome.storage.local.set({ port, token }), { port: bridge.port, token: TOKEN });
    expect(await bridge.waitForConnection(20_000)).toBe(true);
  });

  afterAll(async () => {
    // Closing the agent window first (detaches chrome.debugger) keeps Playwright's shutdown fast;
    // with two CDP clients attached to one tab, context.close() otherwise stalls ~30 s.
    await session?.closeWindow().catch(() => {});
    await context?.close();
    await bridge?.stop();
    site?.close();
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  it('shares the user login session (HttpOnly cookie) with the agent window', async () => {
    const user = await context.newPage();
    await user.goto(`${base}/login?u=alice`);
    const nav = await session.navigate(`${base}/whoami`);
    expect(nav.text).toContain('URL: ' + base + '/whoami');
    const snap = await session.snapshot();
    expect(snap).toContain('Signed in as: alice');
    // The agent works in its own window, separate from the user's tab.
    const status = await session.status();
    expect(status).toMatch(/Agent window: open, 1 tab/);
    expect(status).not.toContain('/login');
  });

  it('types (incl. CJK), selects and clicks via refs', async () => {
    await session.navigate(`${base}/form`);
    let snap = await session.snapshot();
    const typed = await session.type(refFor(snap, /textbox "Name"/), '张三 Alice');
    expect(typed.text).toContain('"张三 Alice"');
    await session.selectOption(refFor(snap, /combobox "Size"/), 'M');
    await session.click(refFor(snap, /button "Save"/));
    await session.waitFor({ text: 'Saved: 张三 Alice / M', timeoutMs: 5000 });

    snap = await session.snapshot();
    await session.click(refFor(snap, /text "Fake button"/));
    await session.waitFor({ text: 'fake clicked', timeoutMs: 5000 });
  });

  it('requires confirmation for commit buttons (approve and deny)', async () => {
    await session.navigate(`${base}/form`);
    const snap = await session.snapshot();
    const ref = refFor(snap, /button "提交订单"/);

    const answer = async (approved: boolean) => {
      for (let i = 0; i < 100; i++) {
        const pending = await sw.evaluate(() => (globalThis as any).sidelane.pendingList());
        if (pending.length) {
          expect(pending[0]).toMatchObject({ action: 'click' });
          await sw.evaluate(([id, ok]) => (globalThis as any).sidelane.respond(id, ok), [pending[0].id, approved] as const);
          return;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('no confirmation appeared');
    };

    // Capture the outcome immediately so the pending rejection is never "unhandled".
    const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));
    const denied = settle(session.click(ref, { reason: 'e2e deny' }));
    await answer(false);
    const d = await denied;
    expect(d.ok).toBe(false);
    expect(!d.ok && d.e.message).toMatch(/did not approve/);
    expect(await session.snapshot({ query: 'ORDER PLACED' })).toMatch(/no lines match/);

    const approved = settle(session.click(ref, { reason: 'e2e approve' }));
    await answer(true);
    const a = await approved;
    if (!a.ok) throw a.e;
    expect(a.v.warnings.join()).toContain('User approved');
    await session.waitFor({ text: 'ORDER PLACED', timeoutMs: 5000 });
  });

  it('requires confirmation before typing into a password field', async () => {
    await session.navigate(`${base}/form`);
    const snap = await session.snapshot();
    const typing = session.type(refFor(snap, /textbox "Password"/), 'secret');
    typing.catch(() => {}); // asserted below
    for (let i = 0; i < 100; i++) {
      const pending = await sw.evaluate(() => (globalThis as any).sidelane.pendingList());
      if (pending.length) {
        await sw.evaluate((id) => (globalThis as any).sidelane.respond(id, false), pending[0].id);
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    await expect(typing).rejects.toThrow(/password field/);
  });

  it('refuses to click through overlays and reports JS dialogs', async () => {
    await session.navigate(`${base}/form`);
    let snap = await session.snapshot();
    const save = refFor(snap, /button "Save"/);
    await session.click(refFor(snap, /button "Show overlay"/));
    await expect(session.click(save)).rejects.toThrow(/covered by <div id="overlay"/);

    await session.navigate(`${base}/form`);
    snap = await session.snapshot();
    const r = await session.click(refFor(snap, /button "Alert"/));
    expect(r.text).toContain('alert dialog opened: "hello from page"');
    expect(await session.snapshot()).toContain('alert dialog is open: "hello from page"');
    await expect(session.click(save)).rejects.toThrow(/dialog is open/);
    expect(await session.handleDialog(true)).toContain('Accepted the alert dialog');
  });

  it('takes screenshots of the agent tab', async () => {
    const shot = await session.screenshot();
    expect(shot.mimeType).toBe('image/jpeg');
    expect(Buffer.from(shot.data, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
  });

  it('extension enforces its boundary: allowlist, agent-window-only, pause switch', async () => {
    const tabs = await sw.evaluate(() => chrome.tabs.query({}).then((ts) => ts.map((t) => ({ id: t.id, url: t.url }))));
    const userTab = tabs.find((t) => t.url?.includes('/login'))!;
    const agentTab = (await agent.request<Array<{ tabId: number }>>('agent.tabs'))[0];

    await expect(agent.request('cdp', { tabId: agentTab.tabId, method: 'Network.getAllCookies', params: {} })).rejects.toThrow(
      /not allowed/,
    );
    await expect(
      agent.request('cdp', { tabId: userTab.id, method: 'Runtime.evaluate', params: { expression: 'document.cookie' } }),
    ).rejects.toThrow(/not in your Sidelane agent window/);
    await expect(
      agent.request('cdp', { tabId: agentTab.tabId, method: 'Page.navigate', params: { url: 'file:///etc/passwd' } }),
    ).rejects.toThrow(/only http/);

    await sw.evaluate(() => chrome.storage.local.set({ paused: true }));
    await expect(session.navigate(`${base}/form`)).rejects.toThrow(/paused by the user/);
    await sw.evaluate(() => chrome.storage.local.set({ paused: false }));
    await session.navigate(`${base}/form`);
  });

  it('adopts tabs and popups spawned by the agent domain (opener lineage + noopener timing)', async () => {
    await session.navigate(`${base}/form`);
    let snap = await session.snapshot();

    // target=_blank link -> new tab inside the agent window
    const r1 = await session.click(refFor(snap, /link "Who am I in a new tab"/));
    expect(r1.text).toMatch(/opened a new tab .*under agent control as tab \[\d+\]/);

    // window.open popup (keeps window.opener) -> popup window joins the domain
    const r2 = await session.click(refFor(snap, /button "Open login popup"/));
    expect(r2.text, r2.text).toMatch(/opened a popup window .*\/popup.*tab \[(\d+)\]/);
    const popupTab = Number(/tab \[(\d+)\]/.exec(r2.text)![1]);
    const listing = await session.tabsAction('list');
    expect(listing).toMatch(new RegExp(`\\[${popupTab}\\] \\(popup window\\)`));

    // the agent can act inside the popup; it talks back to its opener and closes itself
    const mainTab = Number(/\* \[(\d+)\]/.exec(listing)![1]);
    await session.tabsAction('select', { tabId: popupTab });
    const psnap = await session.snapshot();
    expect(psnap).toContain('Authorize?');
    await session.click(refFor(psnap, /button "Authorize"/));
    await session.tabsAction('select', { tabId: mainTab });
    await session.waitFor({ text: 'popup says hi', timeoutMs: 5000 });
    expect(await session.tabsAction('list')).not.toContain('(popup window)');

    // noopener popup: no opener at all, attributed because it appeared right after the agent's click
    snap = await session.snapshot();
    const r3 = await session.click(refFor(snap, /button "Open noopener popup"/));
    expect(r3.text).toMatch(/opened a popup window/);

    // A tab not spawned by the domain is never adopted, even when the browser routes it into the agent
    // window because that was the "last active" one (like a link clicked in another app): it is evicted.
    await new Promise((r) => setTimeout(r, 5200)); // past the attribution window after the agent's last input
    const agentWindowId = (await sw.evaluate(() => (globalThis as any).sidelane.domains())).find((d: any) => d.id === 'agent-A').windowId as number;
    const strayId = (await sw.evaluate(
      async (w) => (await chrome.tabs.create({ windowId: w, url: 'about:blank#stray' })).id,
      agentWindowId,
    ))!;
    await new Promise((r) => setTimeout(r, 500));
    expect((await sw.evaluate((id) => chrome.tabs.get(id), strayId)).windowId).not.toBe(agentWindowId);

    // The user's own new pages are never part of the domain.
    const userTab = await context.newPage();
    await userTab.goto(`${base}/whoami?mine=1`);
    await new Promise((r) => setTimeout(r, 300));
    const all = await agent.request<Array<{ url: string }>>('agent.tabs');
    expect(all.some((t) => t.url.includes('mine=1')), JSON.stringify({ all, errors: domainErrors })).toBe(false);
    await userTab.close();
    await sw.evaluate((id) => chrome.tabs.remove(id), strayId);
  });

  it('intercepts native file pickers while the agent is in control', async () => {
    await session.tabsAction('select', { tabId: (await agent.request<Array<{ tabId: number; kind?: string }>>('agent.tabs')).find((t) => t.kind === 'main')!.tabId });
    await session.navigate(`${base}/form`);
    const snap = await session.snapshot();
    const r = await session.click(refFor(snap, /button "Upload file"|"Upload file"/));
    expect(r.text).toMatch(/tried to open a native file picker\. Sidelane blocked it/);
  });

  it('one-click takeover blocks the agent for the whole domain; handback resumes with a note', async () => {
    await session.navigate(`${base}/form`);
    const agentTab = (await agent.request<Array<{ tabId: number; kind?: string }>>('agent.tabs')).find((t) => t.kind === 'main')!;

    await sw.evaluate(() => (globalThis as any).sidelane.toggleControl());
    expect(await sw.evaluate(() => (globalThis as any).sidelane.getControl())).toBe('human');
    await new Promise((r) => setTimeout(r, 100));

    await expect(session.navigate(`${base}/whoami`)).rejects.toThrow(/taken over/);
    // enforced by the extension itself, not only by the server
    await expect(
      agent.request('cdp', { tabId: agentTab.tabId, method: 'Runtime.evaluate', params: { expression: '1' } }),
    ).rejects.toThrow(/taken over/);
    expect(await session.status()).toContain('the USER has taken over');

    const waiting = session.waitForControl(20_000);
    // the human navigates the agent tab themselves, then hands back with a note
    await sw.evaluate(
      ([id, url]) => chrome.tabs.update(id as number, { url: url as string }),
      [agentTab.tabId, `${base}/whoami`] as const,
    );
    await new Promise((r) => setTimeout(r, 500));
    await sw.evaluate(() => (globalThis as any).sidelane.setControl('agent', { note: '已登录，继续' }));
    const msg = await waiting;
    expect(msg).toContain('"已登录，继续"');
    expect(msg).toMatch(new RegExp(`~ \\[${agentTab.tabId}\\] .*/form → .*/whoami`));
    expect(await session.snapshot()).toContain('Signed in as: alice');
  });

  it('handoff request: the agent asks, the user accepts with one click', async () => {
    expect(await session.requestHandoff('请完成验证码')).toMatch(/Asked the user/);
    const handoffs = await sw.evaluate(() => (globalThis as any).sidelane.handoffs());
    expect(handoffs[0]).toMatchObject({ reason: '请完成验证码' });
    await sw.evaluate((id) => (globalThis as any).sidelane.acceptHandoff(id), handoffs[0].id);
    await new Promise((r) => setTimeout(r, 100));
    await expect(session.snapshot()).rejects.toThrow(/taken over/);
    await sw.evaluate(() => (globalThis as any).sidelane.toggleControl());
    expect(await session.waitForControl(5000)).toContain('handed control back');
  });

  it('gestures: wheel/touchpad/finger scrolling, inner and horizontal scrollers, pinch, hover, drag; captcha sliders refused', async () => {
    await session.navigate(`${base}/gestures`);
    let snap = await session.snapshot();
    const state = async () => {
      await new Promise((r) => setTimeout(r, 400));
      const s = await session.snapshot({ query: 'hx=' });
      return Object.fromEntries([...s.matchAll(/(\w+)=([\d.]+)/g)].map((m) => [m[1], Number(m[2])]));
    };
    await session.scroll('right', 400, undefined, { within: refFor(snap, /text "wide"/) });
    expect((await state()).hx).toBeGreaterThan(0);
    await session.scroll('down', 300, undefined, { within: refFor(snap, /text "row 0"/), input: 'touchpad' });
    let s = await state();
    expect(s.ly).toBeGreaterThan(0);
    expect(s.sy).toBe(0); // only the inner list moved
    await session.scroll('down', 200, undefined, { within: refFor(snap, /text "touch only"/), input: 'touch' });
    expect((await state()).tm).toBeGreaterThan(0);
    await session.pinch(2);
    expect((await state()).pw).toBeGreaterThan(0); // pinch-aware pages (maps) get ctrl+wheel, like a real touchpad pinch
    await session.pinch(0.5);
    snap = await session.snapshot();
    await session.hover(refFor(snap, /button "hover me"/));
    expect(await session.snapshot()).toContain('hover menu');
    snap = await session.snapshot();
    const dr = await session.drag(refFor(snap, /slider "volume"/), { dx: 120 });
    const ds = await state();
    expect(ds.knob, JSON.stringify({ ds, dr, snap: snap.split('\n').filter((l) => /slider|track/.test(l)) })).toBeGreaterThan(80);
    await expect(session.drag(refFor(snap, /slider "拖动滑块完成验证"/), { dx: 200 })).rejects.toThrow(/captcha/);
  });
  it('closes the agent window', async () => {
    expect(await session.closeWindow()).toContain('Closed');
    expect(await session.status()).toContain('Agent window: not open');
  });

  it('two agent sessions at once: own windows, isolated tabs, own takeover and confirmations', async () => {
    const other = new ScopedBridge(bridge, 'agent-B', 'Agent B');
    const sessionB = new BrowserSession(other, POLICY);
    await session.navigate(`${base}/form`);
    await sessionB.navigate(`${base}/whoami`);
    const ds = (await sw.evaluate(() => (globalThis as any).sidelane.domains())) as Array<{ id: string; label: string; windowId: number }>;
    const a = ds.find((d) => d.id === 'agent-A')!;
    const b = ds.find((d) => d.id === 'agent-B')!;
    expect(b.label).toBe('Agent B');
    expect(a.windowId).not.toBe(b.windowId);

    // each sees only its own tabs; B cannot drive A's tab even when it names it
    const tabsA = await agent.request<Array<{ tabId: number }>>('agent.tabs');
    const tabsB = await other.request<Array<{ tabId: number }>>('agent.tabs');
    expect(tabsA.some((x) => tabsB.some((y) => y.tabId === x.tabId))).toBe(false);
    await expect(other.request('cdp', { tabId: tabsA[0].tabId, method: 'Runtime.evaluate', params: { expression: '1' } })).rejects.toThrow(
      /not in your Sidelane agent window/,
    );
    // ... a domain id smuggled into the params is overridden by the scope
    await expect(
      other.request('cdp', { domain: 'agent-A', tabId: tabsA[0].tabId, method: 'Runtime.evaluate', params: { expression: '1' } }),
    ).rejects.toThrow(/not in your Sidelane agent window/);
    expect(await sessionB.snapshot()).toContain('Signed in as: alice'); // same login for both

    // the user takes over A: B keeps working
    await sw.evaluate((id) => (globalThis as any).sidelane.setControl('human', {}, id), 'agent-A');
    await new Promise((r) => setTimeout(r, 200));
    await expect(session.snapshot()).rejects.toThrow(/taken over/);
    expect(await sessionB.snapshot()).toContain('Signed in as: alice');
    await sw.evaluate((id) => (globalThis as any).sidelane.setControl('agent', {}, id), 'agent-A');
    expect(await session.waitForControl(5000)).toContain('handed control back');

    // B's confirmation goes to B only, labelled with B's name
    await sessionB.navigate(`${base}/form`);
    const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));
    const ordering = settle(sessionB.click(refFor(await sessionB.snapshot(), /button "提交订单"/), { reason: 'e2e B' }));
    let pending: Array<{ id: string; label: string; domain: string }> = [];
    for (let i = 0; i < 100 && !pending.length; i++) {
      pending = await sw.evaluate(() => (globalThis as any).sidelane.pendingList());
      if (!pending.length) await new Promise((r) => setTimeout(r, 100));
    }
    expect(pending[0]).toMatchObject({ label: 'Agent B', domain: 'agent-B' });
    await sw.evaluate((id) => (globalThis as any).sidelane.respond(id, true), pending[0].id);
    const done = await ordering;
    if (!done.ok) throw done.e;

    // A acting on the same site right after B is told about B (same login, cart ...)
    const r = await session.click(refFor(await session.snapshot(), /button "Save"/));
    expect(r.warnings.join('\n')).toMatch(/another agent session \(Agent B\) is working on/);

    // B's session ends: its window holds a page, so it is kept for the user but no longer B's
    await other.release();
    const left = (await sw.evaluate(() => (globalThis as any).sidelane.domains())) as Array<{ id: string }>;
    expect(left.map((d) => d.id)).toEqual(['agent-A']);
    expect((await sw.evaluate((w) => chrome.windows.get(w).then(() => true, () => false), b.windowId))).toBe(true);
    await sw.evaluate((w) => chrome.windows.remove(w), b.windowId);

    // a session that ends with only a blank window: the window is closed
    const blank = new ScopedBridge(bridge, 'agent-C', 'Agent C');
    const w = await blank.request<{ windowId: number }>('agent.ensureWindow');
    await blank.release();
    expect((await sw.evaluate((id) => chrome.windows.get(id).then(() => true, () => false), w.windowId))).toBe(false);
    await session.closeWindow();
  });
});
