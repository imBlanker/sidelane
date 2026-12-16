import { fileURLToPath } from 'node:url';
import { JsonLinesProcess } from './jsonl.js';
import type { Coverage, Expect, FocusState, Guard, NativeHost, NativeNodeWithStates, WindowInfo } from './protocol.js';

export const ATSPI_HELPER = fileURLToPath(new URL('../../native/linux/sidelane_atspi.py', import.meta.url));

/** Linux desktop host: AT-SPI 2 through a small Python helper (python-gobject + at-spi2-core). */
export class LinuxHost implements NativeHost {
  readonly platform = 'linux-atspi';

  private constructor(private readonly rpc: JsonLinesProcess) {}

  static async start(python = process.env.SIDELANE_PYTHON || 'python3'): Promise<LinuxHost> {
    try {
      return new LinuxHost(await JsonLinesProcess.start(python, ['-u', ATSPI_HELPER], 'AT-SPI helper'));
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\nThe Linux desktop tools need python3 with PyGObject and at-spi2-core ` +
          '(Arch: python-gobject at-spi2-core; Debian/Ubuntu: python3-gi gir1.2-atspi-2.0).',
      );
    }
  }

  windows(query?: string): Promise<WindowInfo[]> {
    return this.rpc.call('windows', query ? { query } : {});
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
  setValue(windowId: string, ref: string, value: string, expect: Expect): Promise<{ guard: Guard }> {
    return this.rpc.call('setValue', { windowId, ref, value, expect });
  }
  readValue(windowId: string, ref: string): Promise<string> {
    return this.rpc.call('readValue', { windowId, ref });
  }
  screenshot(windowId: string): Promise<{ png: string }> {
    return this.rpc.call('screenshot', { windowId });
  }
  diagnose(): Promise<string | null> {
    return this.rpc.call('diagnose');
  }
  close(): void {
    this.rpc.close();
  }
}
