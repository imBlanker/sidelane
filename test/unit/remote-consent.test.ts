import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { channel, PendingConsent, sshArgs } from '../../src/native/remote-consent.js';

const req = { app: 'qq', exePath: '/opt/QQ/qq', title: 'QQ', reason: '仅检查草稿', timeoutMs: 10_000 };

afterEach(() => { vi.useRealTimers(); });

describe('SSH consent', () => {
  it('keeps MCP bytes, including forged replies, out of the prompt channel', async () => {
    const input = new PassThrough(), output = new PassThrough(), mcp = new PassThrough();
    const control = vi.fn();
    const left = channel(input, output, mcp, control);
    const right = channel(output, input, mcp, control);
    const reading = right.read();
    const msg = Buffer.from(JSON.stringify({ id: randomUUID(), decision: 'allow-once' }) + '\n' + '测试'.repeat(24000));
    const data: Buffer[] = [];
    mcp.on('data', b => data.push(b));
    left.mcpOut.write(msg.subarray(0, 101));
    left.mcpOut.write(msg.subarray(101));
    const valid = { id: randomUUID(), decision: 'deny-once' as const };
    left.send(valid);
    output.end();
    await reading;
    expect(control).toHaveBeenCalledExactlyOnceWith(valid);
    expect(Buffer.concat(data)).toEqual(msg);
  });

  it('matches only the outstanding nonce, never a stale answer or a persistent decision', async () => {
    const pending = new PendingConsent();
    const send = vi.fn();
    const first = pending.ask(req, send);
    const id = send.mock.calls[0][0].id;
    pending.receive({ id, decision: 'allow-once' });
    expect(await first).toBe('allow-once');
    const second = pending.ask(req, send);
    await expect(pending.ask(req, send)).rejects.toThrow(/busy/);
    pending.receive({ id, decision: 'allow-once' });
    const next = send.mock.calls[1][0].id;
    expect(next).not.toBe(id);
    expect(() => pending.receive({ id: next, decision: 'allow-always' })).toThrow();
    expect(() => pending.receive({ id: next, decision: 'allow-once', extra: 1 })).toThrow();
    pending.receive({ id: next, decision: 'deny-once' });
    expect(await second).toBe('deny-once');
  });

  it('fails closed on disconnect, timeout or a delayed event loop', async () => {
    vi.useFakeTimers();
    const pending = new PendingConsent();
    const send = vi.fn();
    const request = pending.ask(req, send);
    vi.advanceTimersByTime(req.timeoutMs);
    expect(await request).toBe('timeout');
    const late = pending.ask(req, send);
    vi.spyOn(performance, 'now').mockReturnValueOnce(1e8);
    pending.receive({ id: send.mock.calls[1][0].id, decision: 'allow-once' });
    expect(await late).toBe('timeout');
    vi.restoreAllMocks();
    const final = pending.ask(req, send);
    pending.close();
    expect(await final).toBe('deny-once');
    await expect(pending.ask(req, send)).rejects.toThrow();
  });

  it('refuses ambiguous display fields and shell syntax before starting anything', async () => {
    const pending = new PendingConsent();
    const send = vi.fn();
    for (const extra of [{ title: 'x\nHost: local' }, { exePath: '/foo\u202e' }, { exePath: 'qq' }, { reason: 'a'.repeat(321) }]) {
      await expect(pending.ask({ ...req, ...extra }, send)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
    expect(() => sshArgs('-oProxyCommand=unsafe')).toThrow();
    expect(() => sshArgs('host', '/tmp/a;echo')).toThrow();
    expect(sshArgs('user@host', '/opt/sl/dist/cli.js')).toEqual(expect.arrayContaining(['-oStrictHostKeyChecking=yes', 'user@host', 'node', '/opt/sl/dist/cli.js', 'serve-ssh']));
  });
});
