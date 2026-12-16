import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { BridgeLike } from '../../src/bridge.js';
import { BrowserSession } from '../../src/browser/session.js';
import { describeAdoption, diffTabs } from '../../src/browser/control.js';
import { mergePolicy } from '../../src/policy/policy.js';
import type { AgentTab } from '../../src/protocol.js';

const A: AgentTab = { tabId: 1, url: 'https://shop.example.com/cart', title: 'Cart', active: true, kind: 'main' };
const B: AgentTab = { tabId: 2, url: 'https://login.example.com/', title: 'Login', active: true, kind: 'popup' };

describe('diffTabs', () => {
  it('reports opened, closed and navigated tabs', () => {
    const after = [{ ...A, url: 'https://shop.example.com/checkout' }, { ...B, tabId: 3 }];
    const d = diffTabs([A, B], after);
    expect(d).toContain('~ [1] https://shop.example.com/cart → https://shop.example.com/checkout');
    expect(d).toContain('+ opened [3] (popup) Login');
    expect(d).toContain('- closed [2] (popup) Login');
  });
  it('says so when nothing changed', () => {
    expect(diffTabs([A], [A])).toBe('(no tab or URL changes)');
  });
});

describe('describeAdoption', () => {
  it('explains popups, timing attribution and moved tabs', () => {
    expect(describeAdoption({ tabId: 9, windowId: 5, kind: 'popup', via: 'opener', url: 'https://idp/' })).toMatch(
      /opened a popup window \(https:\/\/idp\/\); it is now under agent control as tab \[9\]/,
    );
    expect(describeAdoption({ tabId: 9, windowId: 5, kind: 'popup', via: 'timing', url: '' })).toMatch(/attributed by timing/);
    expect(describeAdoption({ tabId: 9, windowId: 1, kind: 'main', via: 'opener+moved', url: 'x' })).toMatch(/moved into the agent window/);
  });
});

class Fake extends EventEmitter implements BridgeLike {
  connected = true;
  control: 'agent' | 'human' = 'agent';
  calls: string[] = [];
  async waitForConnection() {
    return true;
  }
  async request<T>(method: string): Promise<T> {
    this.calls.push(method);
    if (method === 'ext.status') return { version: 't', paused: false, control: this.control, agentWindowId: 1 } as T;
    if (method === 'agent.tabs') return [A] as T;
    if (method === 'control.request') return { shown: true } as T;
    if (method === 'user.focus') return { chromeFocused: false } as T;
    throw new Error(`unexpected ${method}`);
  }
  change(control: 'agent' | 'human', tabs: AgentTab[], note = '') {
    this.control = control;
    this.emit('event', 'control.changed', { control, by: 'user', note, tabs });
  }
}

describe('takeover / handback', () => {
  it('blocks every action while the user holds control, then reports the handback', async () => {
    const bridge = new Fake();
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: async () => {} });
    bridge.change('human', [A]);

    for (const act of [() => s.click('e1'), () => s.navigate('https://x.com'), () => s.snapshot(), () => s.tabsAction('new')]) {
      await expect(act()).rejects.toThrow(/taken over .*browser_wait_for_control/);
    }
    expect(await s.tabsAction('list')).toContain('[1]'); // listing is still fine
    expect(bridge.calls).not.toContain('cdp');

    const waiting = s.waitForControl(10_000);
    setTimeout(() => bridge.change('agent', [{ ...A, url: 'https://shop.example.com/paid' }, B], '已登录，继续'), 10);
    const msg = await waiting;
    expect(msg).toContain('handed control back');
    expect(msg).toContain('"已登录，继续"');
    expect(msg).toContain('~ [1] https://shop.example.com/cart → https://shop.example.com/paid');
    expect(msg).toContain('+ opened [2] (popup)');
  });

  it('wait_for_control returns immediately when the agent already has control, and times out politely', async () => {
    const bridge = new Fake();
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: async () => {} });
    expect(await s.waitForControl(1000)).toMatch(/You have control/);
    bridge.change('human', [A]);
    expect(await s.waitForControl(20)).toMatch(/still has control/);
  });

  it('picks up the control state on (re)connect', async () => {
    const bridge = new Fake();
    bridge.control = 'human';
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: async () => {} });
    bridge.emit('connected');
    await new Promise((r) => setTimeout(r, 5));
    await expect(s.click('e1')).rejects.toThrow(/taken over/);
  });

  it('request_handoff asks the extension', async () => {
    const bridge = new Fake();
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: async () => {} });
    expect(await s.requestHandoff('请完成滑块验证码')).toMatch(/Asked the user to take over/);
    expect(bridge.calls).toContain('control.request');
  });

  it('surfaces adoption and file-picker notes in the next result', async () => {
    const bridge = new Fake();
    const s = new BrowserSession(bridge, mergePolicy({}), { sleep: async () => {} });
    bridge.emit('event', 'domain.adopted', { tabId: 7, windowId: 3, kind: 'popup', via: 'opener', url: 'https://idp.example.com/' });
    bridge.emit('event', 'cdp.event', { tabId: 1, method: 'Page.fileChooserOpened', params: { mode: 'selectSingle' } });
    const listing = await s.tabsAction('list');
    expect(listing).toContain('popup window (https://idp.example.com/)');
    expect(listing).toContain('file picker');
    expect(await s.tabsAction('list')).not.toContain('file picker'); // reported once
  });
});
