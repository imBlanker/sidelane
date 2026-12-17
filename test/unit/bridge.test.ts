import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { Bridge } from '../../src/bridge.js';
import { PROTOCOL_VERSION, WS_PATH } from '../../src/protocol.js';

const TOKEN = 'test-token-0123456789abcdef';
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

function connect(port: number, origin = ORIGIN): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`, { origin });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMessage(ws: WebSocket): Promise<any> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

describe('Bridge', () => {
  let bridge: Bridge;
  beforeEach(async () => {
    bridge = new Bridge({ port: 0, token: TOKEN, helloTimeoutMs: 500 });
    await bridge.start();
  });
  afterEach(async () => {
    await bridge.stop();
  });

  it('rejects non-extension origins at the handshake', async () => {
    await expect(connect(bridge.port, 'https://evil.example')).rejects.toThrow(/401/);
    await expect(connect(bridge.port, '')).rejects.toThrow();
  });

  it('rejects a wrong token', async () => {
    const ws = await connect(bridge.port);
    const code = closed(ws);
    ws.send(JSON.stringify({ type: 'hello', token: 'wrong' }));
    expect(await code).toBe(4001);
    expect(bridge.connected).toBe(false);
  });

  it('refuses an extension that does not speak the domain protocol (it would mix agents)', async () => {
    const ws = await connect(bridge.port);
    const code = closed(ws);
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, protocol: 1 }));
    expect(await code).toBe(4003);
    expect(bridge.connected).toBe(false);
  });

  it('closes connections that never say hello', async () => {
    const ws = await connect(bridge.port);
    expect(await closed(ws)).toBe(4000);
  });

  it('authenticates and relays requests, responses and events', async () => {
    const ws = await connect(bridge.port);
    const welcome = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, extVersion: '9.9.9', protocol: PROTOCOL_VERSION }));
    expect((await welcome).type).toBe('welcome');
    expect(await bridge.waitForConnection(1000)).toBe(true);
    expect(bridge.clientInfo?.extVersion).toBe('9.9.9');

    // extension side: answer every request
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString());
      if (msg.type !== 'req') return;
      if (msg.method === 'echo') ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: true, result: msg.params }));
      else ws.send(JSON.stringify({ type: 'res', id: msg.id, ok: false, error: 'nope' }));
    });
    await expect(bridge.request('echo', { a: 1 })).resolves.toEqual({ a: 1 });
    await expect(bridge.request('other')).rejects.toThrow('nope');

    const evt = new Promise<[string, unknown]>((resolve) => bridge.once('event', (n, d) => resolve([n, d])));
    ws.send(JSON.stringify({ type: 'evt', event: 'confirm.result', data: { id: 'x', approved: true } }));
    expect(await evt).toEqual(['confirm.result', { id: 'x', approved: true }]);

    const pong = nextMessage(ws);
    ws.send(JSON.stringify({ type: 'ping' }));
    expect((await pong).type).toBe('pong');
    ws.close();
  });

  it('times out requests and fails them on disconnect', async () => {
    const ws = await connect(bridge.port);
    ws.send(JSON.stringify({ type: 'hello', token: TOKEN, protocol: PROTOCOL_VERSION }));
    await bridge.waitForConnection(1000);
    await expect(bridge.request('silent', {}, 100)).rejects.toThrow(/Timed out/);
    const pending = bridge.request('silent', {}, 5000);
    ws.close();
    await expect(pending).rejects.toThrow(/disconnected/);
  });

  it('newest authenticated connection wins', async () => {
    const a = await connect(bridge.port);
    a.send(JSON.stringify({ type: 'hello', token: TOKEN, protocol: PROTOCOL_VERSION }));
    await bridge.waitForConnection(1000);
    const aClosed = closed(a);
    const b = await connect(bridge.port);
    b.send(JSON.stringify({ type: 'hello', token: TOKEN, protocol: PROTOCOL_VERSION }));
    expect(await aClosed).toBe(4002);
    expect(bridge.connected).toBe(true);
    b.close();
  });

  it('pins extension ids when configured', () => {
    const pinned = new Bridge({ port: 0, token: TOKEN, extensionIds: ['abcdefghijklmnopabcdefghijklmnop'] });
    expect(pinned.originAllowed(ORIGIN)).toBe(true);
    expect(pinned.originAllowed('chrome-extension://otherotherotherotherotherotherot')).toBe(false);
    expect(pinned.originAllowed('extension://abcdefghijklmnopabcdefghijklmnop')).toBe(true);
  });
});
