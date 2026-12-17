import { execFile, spawn } from 'node:child_process';
import { existsSync, readlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JsonLinesProcess } from './jsonl.js';
import type {
  ConsentDecision,
  ConsentRequest,
  Coverage,
  Expect,
  FocusState,
  Guard,
  NativeHost,
  NativeNodeWithStates,
  ScrollDetail,
  ScrollOp,
  WindowInfo,
} from './protocol.js';

export const ATSPI_HELPER = fileURLToPath(new URL('../../native/linux/sidelane_atspi.py', import.meta.url));

function exeOf(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return undefined;
  }
}

/** GVariant text literal of a string (for gdbus call). */
function gv(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** Notification bodies may be rendered as simple markup. */
function plain(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const NOTIFY = ['--session', '--dest', 'org.freedesktop.Notifications', '--object-path', '/org/freedesktop/Notifications'];

function notifyArgs(summary: string, body: string, actions: string[], timeoutMs: number): string[] {
  return [
    'call', ...NOTIFY, '--method', 'org.freedesktop.Notifications.Notify',
    gv('Sidelane'), '0', gv('dialog-question'), gv(summary), gv(body),
    `[${actions.map(gv).join(', ')}]`, "{'urgency': <byte 2>, 'resident': <true>}", String(timeoutMs),
  ];
}

/** The user's answer from one `gdbus monitor` line about our notification, if it is one. */
export function signalDecision(line: string, id: string | null): ConsentDecision | null {
  if (!id) return null;
  const act = /ActionInvoked \(uint32 (\d+), '([^']*)'\)/.exec(line);
  if (act && act[1] === id && ['allow-once', 'allow-always', 'deny-once'].includes(act[2])) return act[2] as ConsentDecision;
  const closed = /NotificationClosed \(uint32 (\d+), uint32 (\d+)\)/.exec(line);
  if (closed && closed[1] === id) return closed[2] === '1' ? 'timeout' : 'deny-once'; // 1 = expired
  return null;
}

/**
 * The helper reaches AT-SPI through the session bus. MCP clients sometimes start servers with a minimal
 * environment (no DBUS_SESSION_BUS_ADDRESS): fall back to the systemd user bus of this user.
 */
function desktopEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const uid = process.getuid?.();
  if (uid !== undefined) {
    env.XDG_RUNTIME_DIR ||= `/run/user/${uid}`;
    if (!env.DBUS_SESSION_BUS_ADDRESS && existsSync(`${env.XDG_RUNTIME_DIR}/bus`)) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${env.XDG_RUNTIME_DIR}/bus`;
    }
  }
  return env;
}

/** Linux desktop host: AT-SPI 2 through a small Python helper (python-gobject + at-spi2-core). */
export class LinuxHost implements NativeHost {
  readonly platform = 'linux-atspi';

  private constructor(private readonly rpc: JsonLinesProcess) {}

  static async start(python = process.env.SIDELANE_PYTHON || 'python3'): Promise<LinuxHost> {
    try {
      return new LinuxHost(await JsonLinesProcess.start(python, ['-u', ATSPI_HELPER], 'AT-SPI helper', { env: desktopEnv() }));
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\nThe Linux desktop tools need python3 with PyGObject and at-spi2-core ` +
          '(Arch: python-gobject at-spi2-core; Debian/Ubuntu: python3-gi gir1.2-atspi-2.0).',
      );
    }
  }

  async windows(query?: string): Promise<WindowInfo[]> {
    const wins = await this.rpc.call<WindowInfo[]>('windows', query ? { query } : {});
    return wins.map((w) => {
      const exePath = exeOf(w.pid);
      return exePath ? { ...w, exePath } : w;
    });
  }
  focusState(): Promise<FocusState> {
    return this.rpc.call('focusState');
  }
  coverage(windowId: string): Promise<Coverage> {
    return this.rpc.call('coverage', { windowId });
  }
  snapshot(windowId: string, maxNodes: number): Promise<{ title: string; nodes: NativeNodeWithStates[] }> {
    return this.rpc.call('snapshot', { windowId, maxNodes }, 30_000);
  }
  click(windowId: string, ref: string, expect: Expect): Promise<{ guard: Guard }> {
    return this.rpc.call('click', { windowId, ref, expect });
  }
  setValue(windowId: string, ref: string, value: string, expect: Expect): Promise<{ guard: Guard; inputBackend?: 'xwayland' }> {
    return this.rpc.call('setValue', { windowId, ref, value, expect });
  }
  readValue(windowId: string, ref: string): Promise<string> {
    return this.rpc.call('readValue', { windowId, ref });
  }
  /** AT-SPI Component.scroll_to / scroll_to_point (see sidelane_atspi.py): never the pointer. */
  scroll(windowId: string, op: ScrollOp): Promise<{ guard: Guard; detail?: ScrollDetail }> {
    return this.rpc.call('scroll', { windowId, ...op }, 30_000);
  }
  screenshot(windowId: string): Promise<{ png: string }> {
    return this.rpc.call('screenshot', { windowId });
  }
  diagnose(): Promise<string | null> {
    return this.rpc.call('diagnose');
  }

  /**
   * Ask through a desktop notification with action buttons (freedesktop Notifications; KDE, GNOME, ...):
   * notifications never take the keyboard focus. Answered only by a person - agents cannot operate
   * notifications. Closing it counts as "not now"; no answer in time = refused, nothing saved.
   */
  askConsent(req: ConsentRequest): Promise<ConsentDecision> {
    const zh = /^zh/i.test(process.env.LANG ?? process.env.LC_ALL ?? '');
    const summary = zh ? 'Sidelane：允许 Agent 操作这个应用吗？' : 'Sidelane: allow the agent to operate this app?';
    const body = plain(
      [
        `${zh ? '应用' : 'App'}: ${req.app}`,
        `${zh ? '窗口' : 'Window'}: ${req.title}`,
        ...(req.reason ? [`${zh ? '用途' : 'Purpose'}: ${req.reason}`] : []),
        req.exePath,
        zh
          ? '允许后 Agent 会在后台读取并操作它的窗口，不抢焦点；表单最终提交、付款、密码仍由你本人完成。'
          : 'The agent will operate its windows in the background without taking focus; final submissions, payments and passwords stay with you.',
      ].join('\n'),
    );
    const actions = zh
      ? ['allow-once', '允许（本次）', 'allow-always', '始终允许', 'deny-once', '拒绝']
      : ['allow-once', 'Allow (this session)', 'allow-always', 'Always allow', 'deny-once', 'Deny'];
    return new Promise<ConsentDecision>((resolve, reject) => {
      const mon = spawn('gdbus', ['monitor', ...NOTIFY], { stdio: ['ignore', 'pipe', 'ignore'] });
      let id: string | null = null;
      let done = false;
      let buf = '';
      const finish = (d: ConsentDecision | Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        mon.kill();
        if (id && d === 'timeout') {
          execFile('gdbus', ['call', ...NOTIFY, '--method', 'org.freedesktop.Notifications.CloseNotification', id], () => {});
        }
        if (d instanceof Error) reject(d);
        else resolve(d);
      };
      const timer = setTimeout(() => finish('timeout'), req.timeoutMs);
      mon.on('error', (e) => finish(new Error(`cannot ask the user: gdbus is missing (${e.message})`)));
      let notified = false;
      const notify = () => {
        if (notified || done) return;
        notified = true; // the monitor is listening: now it is safe to show the notification
        execFile('gdbus', notifyArgs(summary, body, actions, req.timeoutMs), (err, stdout) => {
          const m = /uint32 (\d+)/.exec(stdout ?? '');
          if (err || !m) finish(new Error(`cannot ask the user: no desktop notification service (${err?.message ?? stdout})`));
          else id = m[1];
        });
      };
      setTimeout(notify, 500); // in case the monitor prints no banner
      mon.stdout.setEncoding('utf8');
      mon.stdout.on('data', (d: string) => {
        buf += d;
        notify();
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const decision = signalDecision(buf.slice(0, i), id);
          buf = buf.slice(i + 1);
          if (decision) finish(decision);
        }
      });
    });
  }

  close(): void {
    this.rpc.close();
  }
}
