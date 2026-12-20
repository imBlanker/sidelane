import { execFile, execFileSync } from 'node:child_process';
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

const NOTIFY_HELPER = fileURLToPath(new URL('../../native/linux/sidelane_notify.py', import.meta.url));

/** Notification bodies may be rendered as simple markup. */
function plain(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Only a single explicit, recognized helper reply can grant consent. */
export function notificationDecision(output: string): ConsentDecision {
  const reply = output.trim();
  if (reply === 'allow-once' || reply === 'allow-always' || reply === 'deny-once' || reply === 'timeout') return reply;
  throw new Error('invalid desktop permission response');
}

/**
 * The helper reaches AT-SPI through the session bus. MCP clients sometimes start servers with a minimal
 * environment (no DBUS_SESSION_BUS_ADDRESS): fall back to the systemd user bus of this user.
 */
export function desktopEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const uid = process.getuid?.();
  if (uid !== undefined) {
    env.XDG_RUNTIME_DIR ||= `/run/user/${uid}`;
    if (!env.DBUS_SESSION_BUS_ADDRESS && existsSync(`${env.XDG_RUNTIME_DIR}/bus`)) {
      env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${env.XDG_RUNTIME_DIR}/bus`;
    }
    // An SSH client starting the shared service has no graphical session environment.
    // Import only display coordinates, never shell commands or another user's settings.
    if (env.SSH_CONNECTION && !env.DISPLAY && !env.WAYLAND_DISPLAY && env.DBUS_SESSION_BUS_ADDRESS === `unix:path=/run/user/${uid}/bus`) {
      try {
        const lines = execFileSync('systemctl', ['--user', 'show-environment'], { env, encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] });
        for (const line of lines.split('\n')) {
          const m = /^(DISPLAY|XAUTHORITY|WAYLAND_DISPLAY)=([/:.a-zA-Z0-9_-]+)$/.exec(line);
          if (m) env[m[1]] = m[2];
        }
      } catch { /* ordinary accessibility may work; the opt-in transport checks its prerequisites */ }
    }
  }
  return env;
}

/** Linux desktop host: AT-SPI 2 through a small Python helper (python-gobject + at-spi2-core). */
export class LinuxHost implements NativeHost {
  readonly platform = 'linux-atspi';

  private constructor(private readonly rpc: JsonLinesProcess, private readonly python: string) {}

  static async start(python = process.env.SIDELANE_PYTHON || 'python3'): Promise<LinuxHost> {
    try {
      return new LinuxHost(await JsonLinesProcess.start(python, ['-u', ATSPI_HELPER], 'AT-SPI helper', { env: desktopEnv() }), python);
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
    const zh = /^zh/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '');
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
    // Keep the Notify sender alive until the user answers. A separate process per prompt also
    // lets other sessions continue to use the shared AT-SPI helper during the wait.
    return new Promise<string>((resolve, reject) => {
      const child = execFile(this.python, [NOTIFY_HELPER], {
        env: desktopEnv(), timeout: req.timeoutMs + 12_000, encoding: 'utf8',
      }, (err, stdout) => err ? reject(err) : resolve(stdout));
      child.stdin?.on('error', reject);
      child.stdin?.end(JSON.stringify({ summary, body, actions, timeoutMs: req.timeoutMs }));
    }).then(notificationDecision);
  }

  close(): void {
    this.rpc.close();
  }
}
