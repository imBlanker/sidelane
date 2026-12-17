import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { BridgeLike } from '../../src/bridge.js';
import { BrowserSession } from '../../src/browser/session.js';
import { mergePolicy } from '../../src/policy/policy.js';
import type { AgentTab, UserFocus } from '../../src/protocol.js';

type Handler = (params: any) => unknown;

/** In-memory stand-in for the extension: routes requests to handlers and records calls. */
class FakeBridge extends EventEmitter implements BridgeLike {
  connected = true;
  calls: Array<{ method: string; params: any }> = [];
  constructor(private handlers: Record<string, Handler>) {
    super();
  }
  async waitForConnection(): Promise<boolean> {
    return this.connected;
  }
  async request<T>(method: string, params?: any): Promise<T> {
    this.calls.push({ method, params });
    const key = method === 'cdp' ? `cdp:${params.method}` : method;
    const h = this.handlers[key];
    if (!h) throw new Error(`unexpected ${key}`);
    return (await h(params)) as T;
  }
  cdpCalls(m: string) {
    return this.calls.filter((c) => c.method === 'cdp' && c.params.method === m);
  }
}

const TAB: AgentTab = { tabId: 7, url: 'https://item.taobao.com/item/1', title: 'Item', active: true };

function pageHandlers(name: string, focus: () => UserFocus): Record<string, Handler> {
  return {
    'agent.tabs': () => [TAB],
    'user.focus': focus,
    'cdp:DOM.describeNode': () => ({ node: { nodeName: 'BUTTON', attributes: ['type', 'button'] } }),
    'cdp:Accessibility.getPartialAXTree': () => ({
      nodes: [{ nodeId: '1', backendDOMNodeId: 42, role: { value: 'button' }, name: { value: name } }],
    }),
    'cdp:DOM.scrollIntoViewIfNeeded': () => ({}),
    'cdp:DOM.getContentQuads': () => ({ quads: [[10, 10, 110, 10, 110, 50, 10, 50]] }),
    'cdp:DOM.getNodeForLocation': () => ({ backendNodeId: 42 }),
    'cdp:Input.dispatchMouseEvent': () => ({}),
    'cdp:Runtime.evaluate': () => ({ result: { value: 'complete' } }),
  };
}

const fastSleep = async () => {};

describe('BrowserSession', () => {
  it('clicks the element center through CDP without asking when not sensitive', async () => {
    const bridge = new FakeBridge(pageHandlers('加入购物车', () => ({ chromeFocused: false })));
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    const r = await s.click('e42');
    expect(r.text).toContain('Clicked button "加入购物车"');
    const mouse = bridge.cdpCalls('Input.dispatchMouseEvent').map((c) => c.params.params);
    expect(mouse.map((m) => m.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(mouse[1]).toMatchObject({ x: 60, y: 30, button: 'left' });
    expect(bridge.calls.some((c) => c.method === 'confirm.request')).toBe(false);
  });

  it('warns (does not pause) when another agent session works on the same site with the same login', async () => {
    const bridge = new FakeBridge(
      pageHandlers('加入购物车', () => ({
        chromeFocused: false,
        peers: [
          { label: 'Codex, pid 9', hostname: 'cart.taobao.com' },
          { label: 'Claude Code, pid 3', hostname: 'example.org' },
        ],
      })),
    );
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    const r = await s.click('e42');
    expect(r.text).toContain('Clicked');
    expect(r.warnings.join('\n')).toMatch(/another agent session \(Codex, pid 9\) is working on taobao\.com/);
    expect(r.warnings.join('\n')).not.toMatch(/Claude Code/);
  });

  it('pauses while the user is on the same site, then proceeds when they leave', async () => {
    let n = 0;
    const bridge = new FakeBridge(
      pageHandlers('加入购物车', () => (++n < 3 ? { chromeFocused: true, hostname: 'cart.taobao.com' } : { chromeFocused: false })),
    );
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    await s.click('e42');
    expect(n).toBe(3);
  });

  it('gives up with "Paused" if the user stays on the same site', async () => {
    let t = 0;
    const bridge = new FakeBridge(pageHandlers('加入购物车', () => ({ chromeFocused: true, hostname: 'detail.tmall.com' })));
    const s = new BrowserSession(bridge, mergePolicy({ conflict: { waitMs: 3000 } }), {
      sleep: async (ms) => {
        t += ms;
      },
      now: () => t,
    });
    await expect(s.click('e42')).rejects.toThrow(/Paused: .*tmall\.com/);
    expect(bridge.cdpCalls('Input.dispatchMouseEvent')).toHaveLength(0);
  });

  it('asks for confirmation on commit buttons and clicks only after approval', async () => {
    const bridge = new FakeBridge({
      ...pageHandlers('提交订单', () => ({ chromeFocused: false })),
      'confirm.request': (p) => {
        setTimeout(() => bridge.emit('event', 'confirm.result', { id: p.id, approved: true }), 5);
        return { shown: true };
      },
    });
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    const r = await s.click('e42', { reason: 'buy the 3 items the user listed' });
    const req = bridge.calls.find((c) => c.method === 'confirm.request')!.params;
    expect(req).toMatchObject({ action: 'click', url: TAB.url, reason: 'buy the 3 items the user listed' });
    expect(req.target).toContain('提交订单');
    expect(r.warnings.join('\n')).toContain('User approved');
    expect(bridge.cdpCalls('Input.dispatchMouseEvent')).toHaveLength(3);
  });

  it('does nothing when the user denies', async () => {
    const bridge = new FakeBridge({
      ...pageHandlers('立即支付', () => ({ chromeFocused: false })),
      'confirm.request': (p) => {
        setTimeout(() => bridge.emit('event', 'confirm.result', { id: p.id, approved: false }), 5);
        return { shown: true };
      },
    });
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    await expect(s.click('e42')).rejects.toThrow(/did not approve/);
    expect(bridge.cdpCalls('Input.dispatchMouseEvent')).toHaveLength(0);
  });

  it('withdraws the prompt and does nothing when the confirmation times out', async () => {
    const bridge = new FakeBridge({
      ...pageHandlers('Place order', () => ({ chromeFocused: false })),
      'confirm.request': () => ({ shown: true }),
      'confirm.cancel': () => true,
    });
    const s = new BrowserSession(bridge, mergePolicy({ confirm: { timeoutMs: 20 } }), { sleep: fastSleep });
    await expect(s.click('e42')).rejects.toThrow(/did not approve/);
    expect(bridge.calls.some((c) => c.method === 'confirm.cancel')).toBe(true);
    expect(bridge.cdpCalls('Input.dispatchMouseEvent')).toHaveLength(0);
  });

  it('refuses to click through an overlay unless forced', async () => {
    const bridge = new FakeBridge({
      ...pageHandlers('Save', () => ({ chromeFocused: false })),
      'cdp:DOM.getNodeForLocation': () => ({ backendNodeId: 99 }),
      'cdp:DOM.resolveNode': (p) => ({ object: { objectId: `obj-${p.params.backendNodeId}` } }),
      'cdp:Runtime.callFunctionOn': () => ({ result: { value: false } }),
      'cdp:Runtime.releaseObjectGroup': () => ({}),
      'cdp:DOM.describeNode': (p) =>
        p.params.backendNodeId === 99
          ? { node: { nodeName: 'DIV', attributes: ['class', 'modal-mask'] } }
          : { node: { nodeName: 'BUTTON', attributes: [] } },
    });
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    await expect(s.click('e42')).rejects.toThrow(/covered by <div class="modal-mask">/);
    await s.click('e42', { force: true });
    expect(bridge.cdpCalls('Input.dispatchMouseEvent')).toHaveLength(3);
  });

  it('reports a stale ref clearly', async () => {
    const bridge = new FakeBridge({
      ...pageHandlers('Save', () => ({ chromeFocused: false })),
      'cdp:DOM.describeNode': () => {
        throw new Error('No node with given id found');
      },
    });
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    await expect(s.click('e42')).rejects.toThrow(/no longer exists/);
  });

  it('blocks actions while a JS dialog is open', async () => {
    const bridge = new FakeBridge(pageHandlers('Save', () => ({ chromeFocused: false })));
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: fastSleep });
    bridge.emit('event', 'cdp.event', { tabId: 7, method: 'Page.javascriptDialogOpening', params: { type: 'confirm', message: 'Sure?' } });
    await expect(s.click('e42')).rejects.toThrow(/confirm dialog is open/);
    bridge.emit('event', 'cdp.event', { tabId: 7, method: 'Page.javascriptDialogClosed', params: {} });
    await s.click('e42');
  });
});
