import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { LinuxHost } from './linux.js';
import type { NativeHost, NativeHostModule } from './protocol.js';

/**
 * Pick the desktop host for this OS.
 * - linux: built in (AT-SPI)
 * - win32: the separate `sidelane-windows` package (MSAA), or the module named by config
 *   `nativeHost` / env SIDELANE_NATIVE_HOST (a package name or a path to its entry file)
 */
function hostModuleName(module?: string): string {
  return process.env.SIDELANE_NATIVE_HOST || module || (process.platform === 'win32' ? 'sidelane-windows' : '');
}

export async function createNativeHost(opts: { binDir: string; module?: string }): Promise<NativeHost> {
  const custom = process.env.SIDELANE_NATIVE_HOST || opts.module;
  if (!custom && process.platform === 'linux') return LinuxHost.start();
  const name = hostModuleName(opts.module);
  if (!name) throw new Error(`desktop_* tools are not supported on ${process.platform} yet.`);
  const mod = await loadModule(name);
  if (typeof mod.createHost !== 'function') throw new Error(`${name} does not export createHost()`);
  return mod.createHost({ binDir: opts.binDir });
}

/**
 * Start a program detached from this process: it survives the agent's terminal closing. On Windows the
 * host module starts it outside our job object and process tree (Node cannot request job breakaway);
 * elsewhere a new session (setsid) is enough.
 */
export async function spawnDetached(opts: { binDir: string; module?: string }, command: string, args: string[]): Promise<void> {
  if (process.platform === 'win32') {
    const name = hostModuleName(opts.module);
    const mod = name ? await loadModule(name).catch(() => null) : null;
    if (mod?.spawnDetached) {
      await mod.spawnDetached({ binDir: opts.binDir }, command, args);
      return;
    }
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

/** Load only the prompt capability; never dispatch remote requests to the Windows desktop host. */
export async function remotePrompter(module?: string) {
  const { askRemoteConsent } = await loadModule(hostModuleName(module));
  if (!askRemoteConsent) throw new Error('Update sidelane-windows: session-only remote prompts are not supported by this host.');
  return askRemoteConsent;
}

/** Global node_modules of the running node (npm -g installs there). */
function globalNodeModules(): string {
  if (process.env.npm_config_prefix) return `${process.env.npm_config_prefix}/node_modules`;
  const binDir = process.execPath.replace(/[\\/][^\\/]+$/, '');
  if (process.platform === 'win32') return `${binDir}/node_modules`;
  return `${binDir}/../lib/node_modules`;
}

async function loadModule(name: string): Promise<NativeHostModule> {
  const isPath = /^([a-zA-Z]:)?[\\/.]/.test(name);
  try {
    if (isPath) return (await import(pathToFileURL(name).href)) as NativeHostModule;
    // Resolve like `require` from here, then from the global node_modules next to the running node.
    const req = createRequire(import.meta.url);
    let resolved: string;
    try {
      resolved = req.resolve(name);
    } catch {
      resolved = createRequire(`${globalNodeModules()}/`).resolve(name);
    }
    return (await import(pathToFileURL(resolved).href)) as NativeHostModule;
  } catch (e) {
    throw new Error(
      `Desktop host ${JSON.stringify(name)} is not installed (${(e as Error).message.split('\n')[0]}). ` +
        (process.platform === 'win32'
          ? 'Install the Windows desktop host: npm i -g sidelane-windows (or set "nativeHost" in ~/.sidelane/config.json to its path).'
          : ''),
    );
  }
}
