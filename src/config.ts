import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PORT } from './protocol.js';
import { mergePolicy, type Policy } from './policy/policy.js';

export interface SidelaneConfig {
  port: number;
  /** Pairing secret shared with the extension. */
  token: string;
  /** If non-empty, only these extension IDs may connect. */
  extensionIds: string[];
  /** Desktop host module (package name or path); default: built-in AT-SPI on Linux, `sidelane-windows` on Windows. */
  nativeHost?: string;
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
    policy: mergePolicy(raw.policy as Parameters<typeof mergePolicy>[0]),
  };
  return { config, path, created };
}
