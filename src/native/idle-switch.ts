import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { desktopEnv } from './linux.js';
import type { WindowInfo } from './protocol.js';

const IDLE_HELPER = fileURLToPath(new URL('../../native/linux/sidelane_idle.py', import.meta.url));

/** Run outside the shared AT-SPI request loop. A pending switch cannot outlive its SSH session.
 * No window text, app-controlled code or key events are sent to the compositor. */
export async function prepareIdleDesktop(source: WindowInfo, terminal: WindowInfo, recheck: () => Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn(process.env.SIDELANE_PYTHON || 'python3', ['-u', IDLE_HELPER], {
    env: desktopEnv(), stdio: ['pipe', 'pipe', 'ignore'], timeout: 25_000,
  });
  const closed = once(child, 'close').catch(() => [1]);
  const stop = () => { child.stdin.destroy(); child.kill(); };
  signal.addEventListener('abort', stop, { once: true });
  child.stdin.on('error', () => child.kill());
  const lines = createInterface({ input: child.stdout });
  try {
    child.stdin.write(JSON.stringify({ pid: source.pid, exe: source.exePath, terminal: terminal.pid }) + '\n');
    let ready = false, done = false;
    for await (const line of lines) {
      if (line === 'ready' && !ready) {
        await recheck();
        signal.throwIfAborted();
        ready = true;
        child.stdin.write('proceed\n');
      } else if (line === 'switched' && ready && !done) {
        done = true;
      } else throw new Error('Idle preparation refused: ' + line.slice(0, 160));
    }
    const [code] = await closed;
    if (!done || code !== 0) throw new Error('Idle preparation unavailable or interrupted. Check the Linux KDE/Wayland prerequisites.');
  } finally {
    signal.removeEventListener('abort', stop);
    lines.close();
    stop();
  }
}
