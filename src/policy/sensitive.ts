import type { ConfirmPolicy, ReservedPolicy } from './policy.js';

/**
 * Is clicking this element reserved for the user personally (final submission of a whole form)?
 * Returns a reason, or null. Checked BEFORE the confirmation policy: reserved actions are refused
 * outright, a confirmation does not unlock them.
 */
export function reservedReason(policy: ReservedPolicy, names: string[]): string | null {
  if (!policy.enabled) return null;
  for (const raw of names) {
    const name = normalizeName(raw);
    if (!name) continue;
    for (const src of policy.patterns) {
      if (new RegExp(src, 'i').test(name)) {
        return `"${truncate(name, 60)}" looks like the final submission of the whole form (matches ${src})`;
      }
    }
  }
  return null;
}

export const RESERVED_HINT =
  'The final submission of a whole form/application is reserved for the user personally: the agent must not ' +
  'click it, not even with confirmation. Make sure everything is filled and saved, then tell the user it is ready ' +
  'to submit. (Per-section save/confirm buttons are fine and need no confirmation.)';

export interface SensitivityInput {
  action: 'click' | 'type' | 'key' | 'select';
  url: string;
  /** Accessible names of the target and of its interactive ancestors (button/link/...). */
  names: string[];
  isPassword?: boolean;
}

export interface SensitivityVerdict {
  sensitive: boolean;
  why?: string;
}

/**
 * Decide whether an action needs explicit human confirmation.
 *
 * This is a best-effort heuristic that catches the common "commit" buttons
 * (pay / place order / transfer). It is NOT a security boundary: an icon-only
 * button with no accessible name will not be caught. The hard boundary is the
 * payment platform's own authentication, which the agent never performs.
 */
export function assessSensitivity(policy: ConfirmPolicy, input: SensitivityInput): SensitivityVerdict {
  if (!policy.enabled) return { sensitive: false };

  for (const src of policy.urlPatterns) {
    if (new RegExp(src, 'i').test(input.url)) {
      return { sensitive: true, why: `page looks like a payment page (matches ${src})` };
    }
  }

  if (input.isPassword && input.action === 'type' && policy.confirmPasswordInput) {
    return { sensitive: true, why: 'typing into a password field' };
  }

  if (input.action === 'click' || input.action === 'select') {
    for (const raw of input.names) {
      const name = normalizeName(raw);
      if (!name) continue;
      for (const src of policy.actionPatterns) {
        if (new RegExp(src, 'i').test(name)) {
          return { sensitive: true, why: `"${truncate(name, 60)}" looks like a commit action (matches ${src})` };
        }
      }
    }
  }

  return { sensitive: false };
}

export function normalizeName(s: string | undefined | null): string {
  return (s ?? '').replace(/\s+/g, ' ').trim();
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}
