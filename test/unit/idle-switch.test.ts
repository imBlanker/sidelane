import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { DesktopSession } from '../../src/native/desktop.js';
import type { NativeHost, WindowInfo } from '../../src/native/protocol.js';
import { mergePolicy } from '../../src/policy/policy.js';

const app = { id: 'app', pid: 41, exePath: '/opt/QQ/qq', app: 'qq', title: 'QQ', minimized: false };
const term = { id: 'term', pid: 42, exePath: '/usr/bin/konsole', app: 'konsole', title: 'Shell', minimized: false };
const request = { prepareBackground: true };

function setup(remote = true) {
  const state = { foreground: 'app' as string | null, windows: [app, term] as WindowInfo[], allow: true, switched: false, change: () => {} };
  const ask = vi.fn(async () => state.allow ? 'allow-once' as const : 'deny-once' as const);
  const lease = vi.fn(async () => {}), unlease = vi.fn(async () => {});
  const host = {
    windows: async () => state.windows,
    focusState: async () => ({ activeWindowId: state.foreground }),
    lease, unlease, askConsent: ask,
  } as unknown as NativeHost;
  const prepare = vi.fn(async (_source: WindowInfo, _terminal: WindowInfo, recheck: () => Promise<void>) => {
    state.change();
    await recheck();
    state.switched = true;
    state.foreground = 'term';
  });
  const desktop = new DesktopSession(async () => host, mergePolicy({}), {
    remotePrompt: remote ? ask : undefined, idleSwitch: { apps: [app.exePath], prepare },
  });
  return { state, desktop, prepare, ask, lease, unlease };
}

describe('SSH bind-time idle preparation', () => {
  it('is off by default; only absolute paths opt in', () => {
    const env = { SIDELANE_HOME: mkdtempSync(join(tmpdir(), 'sl-idle-')) };
    const { config, path } = loadConfig(env);
    expect(config.desktop.remoteIdleSwitch).toEqual([]);
    writeFileSync(path, JSON.stringify({ token: config.token, desktop: { remoteIdleSwitch: [true, 'qq', '*', app.exePath] } }));
    expect(loadConfig(env).config.desktop.remoteIdleSwitch).toEqual([app.exePath]);
  });

  it('requires SSH, exact opt-in, explicit intent and consent before invoking the helper', async () => {
    const local = setup(false);
    await expect(local.desktop.bind('QQ', undefined, request)).rejects.toThrow(/SSH/);
    expect(local.lease).not.toHaveBeenCalled();
    const other = setup();
    other.state.windows[0] = { ...app, exePath: '/tmp/qq' };
    await expect(other.desktop.bind('QQ', undefined, request)).rejects.toThrow(/allowlisted/);
    const denied = setup();
    denied.state.allow = false;
    await expect(denied.desktop.bind('QQ', undefined, request)).rejects.toThrow(/declined/);
    expect(denied.prepare).not.toHaveBeenCalled();
    expect(denied.unlease).toHaveBeenCalledWith('app');
    const read = setup();
    await read.desktop.bind('QQ');
    expect(read.prepare).not.toHaveBeenCalled();
    await expect(read.desktop.bind('QQ', undefined, request)).rejects.toThrow(/new SSH bind/);
    const cancelled = setup();
    await expect(cancelled.desktop.bind('QQ', undefined, { ...request, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(cancelled.prepare).not.toHaveBeenCalled();
    expect(cancelled.unlease).toHaveBeenCalledWith('app');
    const bg = setup();
    bg.state.foreground = term.id;
    await bg.desktop.bind('QQ', undefined, request);
    expect(bg.prepare).not.toHaveBeenCalled();
  });

  it('announces the handoff, rechecks after idle and verifies the exact foreground', async () => {
    const { desktop, ask, state, prepare } = setup();
    await expect(desktop.bind('QQ', undefined, request)).resolves.toContain('fresh snapshot');
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('Konsole') }));
    expect(prepare).toHaveBeenCalledOnce();
    expect(state.switched).toBe(true);
    const failed = setup();
    failed.prepare.mockImplementationOnce(async () => {});
    await expect(failed.desktop.bind('QQ', undefined, request)).rejects.toThrow(/Cannot verify/);
    expect(failed.unlease).toHaveBeenCalledWith('app');
  });

  it('leaves no new binding on ambiguous windows, takeover, identity changes, cancellation or lack of idle', async () => {
    for (const change of ['unknown', 'ambiguous', 'held', 'takeover', 'replace', 'closed', 'no idle']) {
      const { desktop, state, prepare, unlease } = setup();
      if (change === 'unknown') state.foreground = null;
      if (change === 'ambiguous') state.windows.push({ ...term, id: 'second' });
      if (change === 'held') state.windows[1] = { ...term, heldBy: 'someone' };
      if (change === 'no idle') prepare.mockRejectedValueOnce(new Error('not idle'));
      state.change = () => {
        if (change === 'takeover') state.foreground = 'other';
        if (change === 'replace') state.windows[0] = { ...app, pid: 123 };
        if (change === 'closed') void desktop.close();
      };
      await expect(desktop.bind('QQ', undefined, request)).rejects.toThrow();
      expect(state.switched).toBe(false);
      expect(unlease).toHaveBeenCalledWith('app');
      expect(await desktop.status()).toContain('no window');
    }
  });
});
