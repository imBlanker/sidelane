/**
 * Platform-neutral contract between the Sidelane core and a native desktop host.
 *
 * A host drives ONE platform's accessibility stack (Linux: AT-SPI, built in; Windows: MSAA, in the
 * separate `sidelane-windows` package) and must only use channels that do not activate the target
 * window. The core owns everything else: rendering, refs, binding, conflict pause, policies.
 */

export type NodeRole =
  | 'document'
  | 'text'
  | 'textbox'
  | 'button'
  | 'link'
  | 'checkbox'
  | 'radio'
  | 'listitem'
  | 'menuitem'
  | 'tab'
  | 'treeitem'
  | 'img'
  | 'slider'
  | 'combobox'
  | 'other';

export interface NodeStates {
  /** Not rendered at all (hidden). */
  invisible?: boolean;
  /** Rendered but scrolled out of view. */
  offscreen?: boolean;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  /** Editor has focus inside its app, not necessarily desktop foreground focus. */
  internallyFocused?: boolean;
  /** Text field that cannot be typed into (e.g. a picker field). */
  readonly?: boolean;
  /** Password field. */
  protected?: boolean;
  /** Window chrome (title bar, close/minimize buttons): never exposed to the agent. */
  chrome?: boolean;
}

export interface NativeNode {
  /** Child-index path from the window root, e.g. "0.0.3.1". Opaque to the core. */
  ref: string;
  /** Optional stable identity; a different widget can occupy the same child-index path. */
  objectId?: string;
  depth: number;
  role: NodeRole;
  /** Accessible name, or the visible text for text nodes. */
  name: string;
  /** Current value of text fields / sliders. */
  value: string;
}

export interface NativeNodeWithStates extends NativeNode {
  states: NodeStates;
}

export interface WindowInfo {
  /** Opaque, host-defined window id (Windows: HWND; Linux: "pid/index"). */
  id: string;
  title: string;
  /** Executable or application name. */
  app: string;
  pid: number;
  minimized: boolean;
  /** Full path of the executable, when known: the identity the user's per-app consent is bound to. */
  exePath?: string;
  /** The process runs with administrator rights: accessibility access to it is blocked (UIPI). */
  elevated?: boolean;
  /** Set by the shared desktop service: another agent session is using this window. */
  heldBy?: string;
}

export type ScrollOp =
  | { kind: 'intoView'; ref: string; align?: 'top' | 'bottom' | 'left' | 'right' | 'nearest'; expect?: Expect }
  | { kind: 'pick'; ref: string; expect?: Expect }
  | { kind: 'by'; direction: 'up' | 'down' | 'left' | 'right'; pages?: number; ref?: string; expect?: Expect };

export interface ScrollDetail {
  /** pick: the item ended on the selection row. */
  centered?: boolean;
  offsetPx?: number;
  /** by: whether anything moved, how far, and why not. */
  moved?: boolean;
  pixels?: number;
  reason?: string;
}

/** The user's answer to "may the agent operate this app?". */
export type ConsentDecision = 'allow-once' | 'allow-always' | 'deny-once' | 'deny-always' | 'timeout';

export interface ConsentRequest {
  /** Display name of the app. */
  app: string;
  exePath: string;
  /** Title of the window the agent wants. */
  title: string;
  /** What the agent wants to do, in its own words (shown to the user). */
  reason?: string;
  timeoutMs: number;
}

export interface WindowActivity {
  /** The user pressed a key, a mouse button or turned the wheel in this window this long ago. */
  userMsAgo: number | null;
  /** Another program injected input into this window this long ago. */
  programMsAgo: number | null;
  /** Which program, when it identifies itself (e.g. "DeepSeek Harness computer use"). */
  program: string | null;
}

export interface ActivityReport {
  /** False when the platform cannot observe input (then windows is empty). */
  available: boolean;
  userIdleMs: number | null;
  windows: Record<string, WindowActivity>;
}

export interface Guard {
  /** The action made the target the active window although the user did not do anything. */
  targetActivated: boolean;
  /** The user typed/clicked during the action (a focus change is then theirs, not ours). */
  userInputDuring: boolean;
  /** Focus was given back to the previous window. */
  restored: boolean;
  detail?: string;
}

export interface Coverage {
  minimized: boolean;
  /** Share of the window covered by other windows; null when the platform cannot tell (Wayland). */
  coveredPercent: number | null;
  coveredBy: string[];
}

export interface FocusState {
  /** The window the user is currently working in (null: none / unknown). */
  activeWindowId: string | null;
}

export interface Expect {
  role: NodeRole;
  name?: string;
  objectId?: string;
}

export interface NativeHost {
  readonly platform: string;
  windows(query?: string): Promise<WindowInfo[]>;
  focusState(): Promise<FocusState>;
  coverage(windowId: string): Promise<Coverage>;
  snapshot(windowId: string, maxNodes: number): Promise<{ title: string; nodes: NativeNodeWithStates[] }>;
  /** Activate the element without activating its window. */
  click(windowId: string, ref: string, expect: Expect): Promise<{ guard: Guard }>;
  /** Replace the text of a field without activating its window. */
  setValue(windowId: string, ref: string, value: string, expect: Expect): Promise<{ guard: Guard; inputBackend?: 'xwayland' }>;
  readValue(windowId: string, ref: string): Promise<string>;
  /**
   * Scroll in the background through accessibility (never a real wheel: a wheel needs the window under the
   * pointer). intoView: bring an element into view; pick: turn a picker column so the item is on its
   * selection row; by: scroll a page (or the scroll area `ref`) by about `pages` viewports.
   */
  scroll?(windowId: string, op: ScrollOp): Promise<{ guard: Guard; detail?: ScrollDetail }>;
  /** Image (base64; PNG unless mimeType says otherwise) of the window, captured without activating it. May reject as unsupported. */
  screenshot(windowId: string): Promise<{ png: string; mimeType?: string }>;
  /** Who (the user / another program) pressed keys or buttons in these windows, and when. */
  activity?(windowIds: string[]): Promise<ActivityReport>;
  /** Ask the user, on their desktop and without taking their focus, whether the agent may operate an app. */
  askConsent?(req: ConsentRequest): Promise<ConsentDecision>;
  /** Host options: preview = show live previews of windows kept working invisibly. */
  configure?(opts: { preview?: boolean }): Promise<void>;
  /** Shared desktop service: reserve a window for this session (fails if another session holds it). */
  lease?(windowId: string, title: string): Promise<void>;
  unlease?(windowId: string): Promise<void>;
  /** Why windows may be missing (e.g. accessibility disabled), or null if all is well. */
  diagnose?(): Promise<string | null>;
  /**
   * Make sure the app keeps processing the window although it is minimized or covered (apps such as
   * Chromium throttle hidden windows), without activating it and without the user seeing it
   * ("ghost mode" on Windows). Idempotent. Hosts whose platform does not throttle may omit it.
   */
  ensureRenderable?(windowId: string): Promise<Renderable>;
  /** Undo ensureRenderable: give the window back its exact previous state (minimized, z-order, look). */
  release?(windowId: string): Promise<void>;
  close(): void;
}

export interface Renderable {
  /** The window is being kept rendering invisibly right now. */
  ghosted: boolean;
  wasMinimized: boolean;
  coveredPercent: number | null;
  /** The user brought the window to the front since the last call (it was made visible for them). */
  userActivatedMeanwhile: boolean;
}

/** A native host module (e.g. `sidelane-windows`) exports this. */
export interface NativeHostModule {
  createHost(opts: { binDir: string }): Promise<NativeHost>;
  /** Prompt-only helper. The SSH destination is supplied locally, never by the agent or remote app. */
  askRemoteConsent?(opts: { binDir: string; destination: string; signal: AbortSignal }, req: ConsentRequest): Promise<ConsentDecision>;
  /**
   * Start a program fully detached: outside the caller's job object and process tree, so that closing
   * the agent's terminal cannot kill it (used for the shared desktop service on Windows).
   */
  spawnDetached?(opts: { binDir: string }, command: string, args: string[]): Promise<{ pid: number; breakaway: boolean }>;
}

/** Names of window-control buttons. Clicking these is refused even if a host fails to flag them as chrome. */
export const WINDOW_CONTROL_NAMES = /^(关闭|最小化|最大化|还原|恢复|close|minimi[sz]e|maximi[sz]e|restore)$/i;
