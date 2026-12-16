import type { AgentTab, DomainAdopted } from '../protocol.js';

export const HUMAN_CONTROL_MSG =
  'The user has taken over the agent window (one-click takeover). Do not act now. ' +
  'Call browser_wait_for_control to wait until they hand control back.';

function label(t: AgentTab): string {
  return `[${t.tabId}]${t.kind === 'popup' ? ' (popup)' : ''} ${t.title || '(untitled)'} — ${t.url}`;
}

/** What the human changed in the control domain while they had control. */
export function diffTabs(before: AgentTab[], after: AgentTab[]): string {
  const lines: string[] = [];
  const b = new Map(before.map((t) => [t.tabId, t]));
  const a = new Set(after.map((t) => t.tabId));
  for (const t of after) {
    const old = b.get(t.tabId);
    if (!old) lines.push(`+ opened ${label(t)}`);
    else if (old.url !== t.url) lines.push(`~ [${t.tabId}] ${old.url} → ${t.url}`);
  }
  for (const t of before) if (!a.has(t.tabId)) lines.push(`- closed ${label(t)}`);
  return lines.length ? lines.join('\n') : '(no tab or URL changes)';
}

export function describeAdoption(e: DomainAdopted): string {
  const what = e.kind === 'popup' ? 'a popup window' : 'a new tab';
  const how = e.via.startsWith('timing') ? ' (attributed by timing: it had no opener)' : '';
  const moved = e.via.endsWith('+moved') ? ' It had landed in one of the user\'s windows and was moved into the agent window.' : '';
  return (
    `The page opened ${what} (${e.url || 'about:blank'}); it is now under agent control as tab [${e.tabId}]${how}.${moved} ` +
    'Use browser_tabs select to act in it.'
  );
}
