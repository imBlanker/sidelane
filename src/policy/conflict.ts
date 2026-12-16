import type { UserFocus } from '../protocol.js';
import { sameSite, siteOf } from './site.js';

/**
 * Returns a human-readable reason if the agent should not act right now
 * because the human is busy with the same thing, otherwise null.
 *
 * Rules:
 * - The human focused the agent window  -> they are watching or taking over; pause.
 * - The human's focused tab is on the same site (or site group) as the agent -> pause,
 *   because both share one session (cart, CSRF tokens, single-session logins...).
 * - Browser not focused (the human is in another app) -> no conflict.
 */
export function conflictReason(
  focus: UserFocus,
  agentHosts: Array<string | null | undefined>,
  siteGroups: string[][] = [],
): string | null {
  if (!focus.chromeFocused) return null;
  if (focus.isAgentWindow) {
    return 'the user is interacting with the Sidelane agent window';
  }
  const userHost = focus.hostname;
  if (!userHost) return null;
  for (const h of agentHosts) {
    if (h && sameSite(h, userHost, siteGroups)) {
      return `the user is active on ${siteOf(userHost)} in another browser window (same session as the agent)`;
    }
  }
  return null;
}
