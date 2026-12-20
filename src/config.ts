import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from './protocol.js';
import { mergePolicy, type Policy } from './policy/policy.js';

export interface DesktopConfig {
  /**
   * "ask" (default): the user is asked, on their desktop, before an agent may operate an app (once per
   * agent session, or remembered). "allow": never ask - only for unattended test machines.
   */
  consent: 'ask' | 'allow';
  consentTimeoutMs: number;
  /** Show a live preview of windows kept working invisibly (Windows). */
  preview: boolean;
  /** Exact Linux executables eligible for explicit SSH bind-time idle preparation. */
  remoteIdleSwitch: string[];
}

export const DEFAULT_DESKTOP: DesktopConfig = { consent: 'ask', consentTimeoutMs: 120_000, preview: true, remoteIdleSwitch: [] };

export interface SidelaneConfig {
  port: number;
  /** Pairing secret shared with the extension. */
  token: string;
  /** If non-empty, only these extension IDs may connect. */
  extensionIds: string[];
  /** Desktop host module (package name or path); default: built-in AT-SPI on Linux, `sidelane-windows` on Windows. */
  nativeHost?: string;
  desktop: DesktopConfig;
  policy: Policy;
}

export interface LoadedConfig {
  config: SidelaneConfig;
  path: string;
  created: boolean;
}

type Env = Record<string, string | undefined>;

export function configDir(env: Env = process.env): string {
  return env.SIDELANE_HOME || join(homedir(), '.sidelane');
}

export function configPath(env: Env = process.env): string {
  return join(configDir(env), 'config.json');
}

/**
 * Load ~/.sidelane/config.json, creating it (with a fresh random token) on first run.
 * Env overrides: SIDELANE_HOME, SIDELANE_PORT, SIDELANE_TOKEN.
 */
export function loadConfig(env: Env = process.env): LoadedConfig {
  const path = configPath(env);
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`Cannot parse ${path}: ${(e as Error).message}`);
    }
  }

  let created = false;
  if (typeof raw.token !== 'string' || raw.token.length < 16) {
    raw.token = randomBytes(24).toString('base64url');
    if (typeof raw.port !== 'number') raw.port = DEFAULT_PORT;
    mkdirSync(configDir(env), { recursive: true });
    writeFileSync(path, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
    created = true;
  }

  const port = Number(env.SIDELANE_PORT ?? raw.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(env.SIDELANE_PORT ?? raw.port)}`);
  }

  const config: SidelaneConfig = {
    port,
    token: env.SIDELANE_TOKEN || (raw.token as string),
    extensionIds: Array.isArray(raw.extensionIds) ? (raw.extensionIds as string[]) : [],
    nativeHost: typeof raw.nativeHost === 'string' ? raw.nativeHost : undefined,
    desktop: parseDesktop(raw.desktop),
    policy: mergePolicy(raw.policy as Parameters<typeof mergePolicy>[0]),
  };
  return { config, path, created };
}

function parseDesktop(raw: unknown): DesktopConfig {
  const d = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof DesktopConfig, unknown>>;
  const timeout = Number(d.consentTimeoutMs);
  return {
    consent: d.consent === 'allow' ? 'allow' : 'ask',
    consentTimeoutMs: Number.isFinite(timeout) && timeout >= 10_000 && timeout <= 600_000 ? timeout : DEFAULT_DESKTOP.consentTimeoutMs,
    preview: d.preview === false ? false : true,
    remoteIdleSwitch: Array.isArray(d.remoteIdleSwitch)
      ? d.remoteIdleSwitch.filter((s): s is string => typeof s === 'string' && s.startsWith('/') && !s.includes('\0'))
      : [],
  };
}
