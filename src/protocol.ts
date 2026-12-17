/**
 * Wire protocol between the Sidelane MCP server (WebSocket server, 127.0.0.1)
 * and the Sidelane browser extension (WebSocket client).
 *
 * The extension connects, sends `hello` with the pairing token, and the server
 * answers `welcome`. After that the server sends `req` messages and the
 * extension answers with `res`; the extension may push `evt` at any time.
 *
 * Keep in sync with extension/background.js.
 *
 * Protocol 2: several agent sessions share one extension. Every agent request carries `domain` (the
 * agent session's id, injected by the shared service, never chosen by the agent) and `label` (shown to
 * the user); the extension keeps one control domain per session (its own agent window, popups,
 * takeover state, confirmations), and every domain event carries `domain`.
 */

export const PROTOCOL_VERSION = 2;
export const DEFAULT_PORT = 47821;
export const WS_PATH = '/sidelane';

export type ExtToServer =
  | { type: 'hello'; token: string; protocol?: number; extVersion?: string; userAgent?: string }
  | { type: 'res'; id: string; ok: true; result?: unknown }
  | { type: 'res'; id: string; ok: false; error: string }
  | { type: 'evt'; event: string; data?: unknown }
  | { type: 'ping' };

export type ServerToExt =
  | { type: 'welcome'; protocol: number; serverVersion: string }
  | { type: 'req'; id: string; method: string; params?: unknown }
  | { type: 'pong' };

/** Result of `user.focus`: what the human is looking at right now. */
export interface UserFocus {
  /** Whether any browser window of this profile has OS focus. */
  chromeFocused: boolean;
  /** Whether the focused window is the agent window (the user is watching / intervening). */
  isAgentWindow?: boolean;
  /** Hostname of the active tab in the focused window (only the hostname is shared). */
  hostname?: string | null;
  /** Other agent sessions that acted in the last seconds, and on which site (they share the user's logins). */
  peers?: Array<{ label: string; hostname: string | null }>;
}

/** Who drives the control domain right now. */
export type ControlState = 'agent' | 'human';

/** A tab of the control domain (agent window or a popup window it spawned). */
export interface AgentTab {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  windowId?: number;
  kind?: 'main' | 'popup';
}

export interface EnsureWindowResult {
  windowId: number;
  tabId: number;
  created: boolean;
}

export interface ExtStatus {
  version: string;
  paused: boolean;
  control?: ControlState;
  agentWindowId: number | null;
  popupWindowIds?: number[];
  /** Number of agent sessions with an agent window. */
  domains?: number;
}

/** Event `control.changed`: the user took over or handed back (the whole domain at once). */
export interface ControlChanged {
  control: ControlState;
  /** user | handoff-request | window-closed */
  by: string;
  /** Optional note typed by the user when handing back. */
  note?: string;
  /** Domain tabs at the moment of the change. */
  tabs: AgentTab[];
}

/** Event `domain.adopted`: a tab/popup spawned by the domain was adopted into it. */
export interface DomainAdopted {
  tabId: number;
  windowId: number;
  kind: 'main' | 'popup';
  /** opener | timing, optionally with "+moved" (pulled out of a user window). */
  via: string;
  url: string;
}

/** Event `cdp.event`: a forwarded DevTools protocol event from an agent tab. */
export interface CdpEventData {
  tabId: number;
  method: string;
  params?: Record<string, unknown>;
}

/** Request `confirm.request`: ask the human to approve one sensitive action. */
export interface ConfirmRequest {
  id: string;
  /** click | type | key */
  action: string;
  /** Accessible name / description of the element. */
  target?: string;
  url?: string;
  /** Why the agent wants to do it (free text from the agent). */
  reason?: string;
  /** Why Sidelane thinks this needs confirmation. */
  why: string;
}

/** Event `confirm.result`. */
export interface ConfirmResult {
  id: string;
  approved: boolean;
}
