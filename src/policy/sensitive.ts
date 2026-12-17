import type { ConfirmPolicy, ReservedPolicy } from './policy.js';

/**
 * Does clicking this element look like the final submission of a whole form? Returns a reason, or null.
 * What happens then is decided by checkFinalSubmission (policy.reserved.mode).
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

/** Shortest quote accepted as the user's instruction (a bare "ok" is not an instruction to submit). */
const MIN_INSTRUCTION = 2;

export class FinalSubmissionError extends Error {}

/**
 * Final submission of a whole form (policy.reserved.mode "ask-user", the default): the user decides, by
 * telling the agent in the conversation - not Sidelane, and not the agent. Without the user's words
 * the call is stopped and the agent is told to ask; with them it proceeds and the words are reported
 * back (so the decision is visible in the transcript). mode "refuse" keeps the old behaviour (never).
 * Returns a note for the result, or null if this is not a final submission.
 */
export function checkFinalSubmission(policy: ReservedPolicy, names: string[], userInstruction: string | undefined): string | null {
  const reason = reservedReason(policy, names);
  if (!reason) return null;
  if (policy.mode === 'refuse') throw new FinalSubmissionError(`Refused: ${reason}. ${RESERVED_HINT}`);
  const words = (userInstruction ?? '').trim();
  if (words.length < MIN_INSTRUCTION) {
    throw new FinalSubmissionError(
      `Not done: ${reason}. Whether to submit is the user's decision, given to you in this conversation. ` +
        'If the user has explicitly told you to submit this, call again with userInstruction set to their exact words. ' +
        'If they have not said so explicitly, ask them now (say what will be submitted, where) and wait for their answer; ' +
        'do not decide yourself and do not infer it from earlier tasks, a "keep going" mode or other windows.',
    );
  }
  return `Final submission done on the user's instruction: "${truncate(words, 200)}".`;
}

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
