import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PassThrough, Writable, type Readable } from 'node:stream';
import { z } from 'zod';
import type { ConsentDecision, ConsentRequest } from './protocol.js';

// One authenticated SSH stdio connection per MCP session. Only the two launchers see
// control frames: even a complete, forged approval on MCP stdin is opaque MCP data.
const decision = z.enum(['allow-once', 'deny-once', 'timeout']);
const reply = z.strictObject({ id: z.uuid(), decision });
// Refuse line breaks, directional overrides and invisible controls rather than let an
// app or agent place text in another field or disguise the executable path.
const field = z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u);
const prompt = z.strictObject({
  id: z.uuid(),
  app: field.min(1).max(100), exePath: field.startsWith('/').max(320),
  title: field.max(240), reason: field.max(320).optional(),
  timeoutMs: z.number().int().min(10_000).max(600_000),
});
type Answer = z.infer<typeof decision>;
type Frame = z.infer<typeof prompt> | z.infer<typeof reply> | { data: string };
type Send = (frame: Frame) => void;

/** MCP is a byte stream, not necessarily one message or even one UTF-8 character per write. */
export function channel(input: Readable, output: Writable, mcpIn: Writable, control: (frame: unknown) => void) {
  const send = (frame: Frame) => output.write(JSON.stringify(frame) + '\n');
  const mcpOut = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (let i = 0; i < chunk.length; i += 48 * 1024) {
        send({ data: chunk.subarray(i, i + 48 * 1024).toString('base64') });
      }
      if (output.writableNeedDrain) output.once('drain', done);
      else done();
    },
  });
  const read = async () => {
    let buf = '';
    input.setEncoding('utf8');
    for await (const chunk of input) {
      buf += chunk;
      let end;
      while ((end = buf.indexOf('\n')) >= 0) {
        if (end > 70_000) throw new Error('Oversized SSH frame');
        const frame = JSON.parse(buf.slice(0, end));
        buf = buf.slice(end + 1);
        if (typeof frame?.data === 'string' && Object.keys(frame).length === 1) {
          if (!mcpIn.write(Buffer.from(frame.data, 'base64'))) await new Promise<void>(r => mcpIn.once('drain', r));
        } else control(frame);
      }
      if (buf.length > 70_000) throw new Error('Oversized SSH frame');
    }
  };
  return { send, mcpOut, read };
}

/** Linux owns the deadline, the mapping to the app, and all grants. No shared reply endpoint. */
export class PendingConsent {
  private pending?: { id: string; finish: (answer: Answer) => void };
  private closed = false;

  async ask(req: ConsentRequest, send: Send): Promise<Answer> {
    if (this.closed || this.pending) throw new Error('Remote prompt channel unavailable or busy');
    const id = randomUUID();
    const frame = prompt.safeParse({ ...req, id });
    if (!frame.success) throw new Error('Invalid or oversized remote permission request');
    const deadline = performance.now() + req.timeoutMs;
    return new Promise<Answer>((resolve) => {
      const timer = setTimeout(() => finish('timeout'), req.timeoutMs);
      const finish = (answer: Answer) => {
        clearTimeout(timer);
        this.pending = undefined;
        resolve(performance.now() < deadline ? answer : 'timeout');
      };
      this.pending = { id, finish };
      try { send(frame.data); } catch { finish('deny-once'); }
    });
  }

  receive(frame: unknown) {
    const result = reply.safeParse(frame);
    if (!result.success) throw new Error('Invalid SSH consent response');
    if (result.data.id === this.pending?.id) this.pending.finish(result.data.decision);
  }

  close() {
    this.closed = true;
    this.pending?.finish('deny-once');
  }
}

export function linuxChannel(onClose: () => void) {
  if (process.platform !== 'linux' || !process.env.SSH_CONNECTION) throw new Error('Expected a Linux SSH session');
  const pending = new PendingConsent();
  const input = new PassThrough();
  const wire = channel(process.stdin, process.stdout, input, frame => pending.receive(frame));
  const close = () => { pending.close(); onClose(); };
  process.stdout.once('error', close);
  void wire.read().then(close, close);
  return { input, output: wire.mcpOut, ask: (req: ConsentRequest) => pending.ask(req, wire.send) };
}

export function sshArgs(destination: string, cli?: string): string[] {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,95}$/.test(destination) || (cli !== undefined && !/^\/[a-zA-Z0-9_./-]+$/.test(cli))) {
    throw new Error('Usage: sidelane remote <ssh-host> [/absolute/path/to/dist/cli.js]');
  }
  return ['-T', '-a', '-x', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oClearAllForwardings=yes',
    '-oServerAliveInterval=10', '-oServerAliveCountMax=3', destination, ...(cli ? ['node', cli] : ['sidelane']), 'serve-ssh'];
}

/** The only Windows-side operation selected by the peer is a session-only human prompt. */
export async function windowsProxy(destination: string, cli: string | undefined,
  ask: (req: ConsentRequest, signal: AbortSignal) => Promise<ConsentDecision>) {
  if (process.platform !== 'win32') throw new Error('Remote prompt receiver requires Windows');
  const executable = join(process.env.SystemRoot || 'C:\Windows', 'System32', 'OpenSSH', 'ssh.exe');
  const ssh = spawn(executable, sshArgs(destination, cli), { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const stop = new AbortController();
  let busy = false;
  const wire = channel(ssh.stdout, ssh.stdin, process.stdout, frame => {
    const parsed = prompt.safeParse(frame);
    if (!parsed.success || busy) throw new Error('Invalid or overlapping remote prompt');
    const { id, ...req } = parsed.data;
    busy = true;
    void ask(req, stop.signal).catch(() => 'deny-once').then(value => {
      busy = false;
      if (!stop.signal.aborted) wire.send({ id, decision: decision.safeParse(value).data ?? 'deny-once' });
    });
  });
  const close = () => {
    stop.abort();
    process.stdin.unpipe(wire.mcpOut);
    process.stdin.pause();
    ssh.kill();
  };
  ssh.once('error', err => { process.stderr.write('SSH failed: ' + err.message + '\n'); process.exitCode = 1; close(); });
  ssh.stdin.once('error', close);
  process.stdout.once('error', close);
  process.stdin.once('end', close);
  process.stdin.pipe(wire.mcpOut);
  try {
    await wire.read();
    if (!stop.signal.aborted) throw new Error('Remote SSH session ended');
  } finally { close(); }
}
