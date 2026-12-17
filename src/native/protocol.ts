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
  setValue(windowId: string, ref: string, value: string, expect: Expect): Promise<{ guard: Guard }>;
  readValue(windowId: string, ref: string): Promise<string>;
  /** PNG (base64) of the window, captured without activating it. May reject as unsupported. */
  screenshot(windowId: string): Promise<{ png: string }>;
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
}

/** Names of window-control buttons. Clicking these is refused even if a host fails to flag them as chrome. */
export const WINDOW_CONTROL_NAMES = /^(关闭|最小化|最大化|还原|恢复|close|minimi[sz]e|maximi[sz]e|restore)$/i;
