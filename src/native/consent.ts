import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

export type StoredDecision = 'allow' | 'deny';

export interface ConsentRecord {
  decision: StoredDecision;
  /** Display name of the app. */
  app: string;
  exePath: string;
  savedAt: string;
}

interface ConsentFile {
  version: 1;
  apps: Record<string, ConsentRecord>;
}

/**
 * The user's remembered per-app decisions ("always allow" / "always deny"), in ~/.sidelane/consent.json.
 * Only explicit "remember my choice" answers are stored; one-time answers live in the agent session's
 * memory and vanish with it, so nothing piles up. Identity is the exact executable path (case-insensitive
 * on Windows): no fuzzy matching, so a different program can never inherit another app's permission.
 * Read fresh on every check, so a revocation applies at once.
 */
export class ConsentStore {
  constructor(readonly path: string) {}

  /** Identity of an app: its full executable path (lower-cased on Windows), else its name. */
  static appId(w: { exePath?: string; app: string }, platform: NodeJS.Platform = process.platform): string {
    if (w.exePath) return platform === 'win32' ? w.exePath.replace(/\//g, '\\').toLowerCase() : w.exePath;
    return `app:${w.app}`;
  }

  private read(): ConsentFile {
    if (!existsSync(this.path)) return { version: 1, apps: {} };
    try {
      const f = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<ConsentFile>;
      return { version: 1, apps: f.apps && typeof f.apps === 'object' ? f.apps : {} };
    } catch (e) {
      // A damaged file must not silently grant anything: treat it as "ask".
      throw new Error(`Cannot read ${this.path}: ${(e as Error).message}`);
    }
  }

  private write(f: ConsentFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      /* not supported on this filesystem */
    }
  }

  get(appId: string): ConsentRecord | null {
    return this.read().apps[appId] ?? null;
  }

  set(appId: string, rec: Omit<ConsentRecord, 'savedAt'>): void {
    const f = this.read();
    f.apps[appId] = { ...rec, savedAt: new Date().toISOString() };
    this.write(f);
  }

  list(): Array<[string, ConsentRecord]> {
    return Object.entries(this.read().apps);
  }

  /** Forget decisions matching an app id, an executable path or file name, or an app name (case-insensitive). */
  remove(match: string): string[] {
    const f = this.read();
    const m = match.toLowerCase();
    const hit = Object.entries(f.apps)
      .filter(([id, r]) => id.toLowerCase() === m || r.exePath.toLowerCase() === m || basename(r.exePath).toLowerCase() === m || r.app.toLowerCase() === m)
      .map(([id]) => id);
    for (const id of hit) delete f.apps[id];
    if (hit.length) this.write(f);
    return hit;
  }
}
