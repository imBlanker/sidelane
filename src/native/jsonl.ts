import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/**
 * JSON-lines RPC to a helper process: one request object per line on stdin, one reply per line on
 * stdout ({id, ok, result|error}); the helper first prints {"ready": true}. Exported for host plugins.
 */
export class JsonLinesProcess {
  private buf = '';
  private seq = 0;
  private readonly waiters = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readyResolve?: () => void;

  private constructor(private readonly proc: ChildProcessWithoutNullStreams, private readonly label: string) {
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d: string) => this.onData(d));
    proc.on('exit', () => {
      for (const w of this.waiters.values()) {
        clearTimeout(w.timer);
        w.reject(new Error(`the ${label} exited`));
      }
      this.waiters.clear();
    });
  }

  /**
   * detached: the helper is not killed together with this process (Windows: not put into Node's
   * kill-on-close job). It then still exits when its stdin closes, after cleaning up - which matters for
   * helpers that change other windows (ghost mode): a hard kill would skip that cleanup.
   */
  static async start(
    command: string,
    args: string[],
    label: string,
    opts: { env?: NodeJS.ProcessEnv; detached?: boolean } = {},
  ): Promise<JsonLinesProcess> {
    const proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: opts.env ?? process.env,
      detached: opts.detached ?? false,
    });
    let stderr = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d: string) => (stderr = (stderr + d).slice(-2000)));
    const rpc = new JsonLinesProcess(proc, label);
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`the ${label} did not start: ${stderr}`)), 15_000);
      rpc.readyResolve = () => {
        clearTimeout(t);
        resolve();
      };
      proc.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
      proc.once('exit', (code) => {
        clearTimeout(t);
        reject(new Error(`the ${label} exited with code ${code}: ${stderr.trim()}`));
      });
    });
    return rpc;
  }

  private onData(d: string): void {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; ready?: boolean };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.ready) {
        this.readyResolve?.();
        continue;
      }
      if (msg.id === undefined) continue;
      const w = this.waiters.get(msg.id);
      if (!w) continue;
      this.waiters.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg.result);
      else w.reject(new Error(msg.error ?? `${this.label} error`));
    }
  }

  call<T>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`the ${this.label} timed out (${cmd})`));
      }, timeoutMs);
      this.waiters.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
    });
  }

  close(): void {
    this.proc.stdin.end();
    setTimeout(() => this.proc.kill(), 1000).unref();
  }
}
