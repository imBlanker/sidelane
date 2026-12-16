/**
 * Turn a Chrome accessibility tree (CDP `Accessibility.getFullAXTree`) into a
 * compact, line-oriented text the model can read, e.g.
 *
 *   - heading "Checkout" [level=1]
 *   - textbox "Name" value="Alice" [ref=e42]
 *   - button "Save" [ref=e57]
 *
 * A ref is `e<backendDOMNodeId>`: stable for the lifetime of the DOM node, so
 * no server-side cache is needed. Text leaves also get refs because many sites
 * use clickable <div>s that have no ARIA role.
 */

export interface AXValue {
  type?: string;
  value?: unknown;
}
export interface AXProperty {
  name: string;
  value: AXValue;
}
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: AXProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

export interface SnapshotOptions {
  /** full: interactive elements + headings + text; interactive: only actionable elements and headings. */
  mode?: 'full' | 'interactive';
  /** Only lines containing this text (case-insensitive). */
  query?: string;
  /** Skip this many lines (pagination for long pages). */
  offset?: number;
  /** Max characters of output. */
  maxChars?: number;
}

export interface SnapshotResult {
  text: string;
  totalLines: number;
  shownFrom: number;
  shownTo: number;
  truncated: boolean;
}

/** Elements you act on. Rendered with a ref and NOT recursed into (their name already contains their text). */
export const LEAF_INTERACTIVE = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'option', 'treeitem', 'slider', 'spinbutton', 'textbox', 'searchbox', 'textField', 'TextField',
  'PopUpButton', 'ToggleButton', 'DisclosureTriangle',
]);

/** Interactive containers: rendered with a ref AND recursed into (to see their options). */
export const CONTAINER_INTERACTIVE = new Set(['combobox', 'listbox', 'menu', 'menubar', 'tree', 'grid', 'tablist', 'radiogroup']);

/** Structural roles worth a line of their own (only if they have a name, except the always-kept ones). */
const ALWAYS_KEEP = new Set(['dialog', 'alertdialog', 'alert', 'form', 'table', 'main', 'navigation', 'search']);
const KEEP_IF_NAMED = new Set([
  'region', 'group', 'list', 'toolbar', 'tabpanel', 'article', 'complementary', 'banner', 'contentinfo',
  'figure', 'row', 'cell', 'columnheader', 'rowheader', 'status', 'progressbar', 'meter', 'listitem',
]);
const SKIP = new Set(['InlineTextBox', 'LineBreak']);
const TEXT = new Set(['StaticText', 'text']);
const IMAGE = new Set(['img', 'image', 'Image']);

const BOOL_STATES = ['focused', 'disabled', 'expanded', 'selected', 'pressed', 'required', 'readonly', 'modal'];

function str(v: AXValue | undefined): string {
  if (!v || v.value === undefined || v.value === null) return '';
  return String(v.value).replace(/\s+/g, ' ').trim();
}

/** Scalar value of an AX property (CDP sends strings, numbers or booleans). */
type AXScalar = string | number | boolean | undefined;

function prop(node: AXNode, name: string): AXScalar {
  const v = node.properties?.find((p) => p.name === name)?.value?.value;
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : undefined;
}

function quote(s: string, max = 120): string {
  const t = s.length > max ? s.slice(0, max - 1) + '…' : s;
  return JSON.stringify(t);
}

export function refOf(backendNodeId: number): string {
  return `e${backendNodeId}`;
}

export function parseRef(ref: string): number {
  const m = /^e(\d+)$/.exec(ref.trim());
  if (!m) throw new Error(`Invalid ref ${JSON.stringify(ref)}: use a ref like "e123" taken from browser_snapshot.`);
  return Number(m[1]);
}

function describe(node: AXNode, role: string, withRef: boolean): string {
  const name = str(node.name);
  let line = `- ${role}`;
  if (name) line += ` ${quote(name)}`;
  const value = str(node.value);
  if (value && value !== name) line += ` value=${quote(value, 80)}`;

  const attrs: string[] = [];
  const level = prop(node, 'level');
  if (level !== undefined) attrs.push(`level=${String(level)}`);
  const checked = prop(node, 'checked');
  if (checked === 'true' || checked === true) attrs.push('checked');
  else if (checked === 'mixed') attrs.push('mixed');
  for (const s of BOOL_STATES) {
    const v = prop(node, s);
    if (v === true || v === 'true') attrs.push(s);
  }
  if (withRef && node.backendDOMNodeId !== undefined) attrs.push(`ref=${refOf(node.backendDOMNodeId)}`);
  if (attrs.length) line += ` [${attrs.join('] [')}]`;
  return line;
}

/** Render all nodes to lines (before query/pagination). */
export function renderLines(nodes: AXNode[], mode: 'full' | 'interactive' = 'full'): string[] {
  if (nodes.length === 0) return [];
  const byId = new Map<string, AXNode>();
  for (const n of nodes) byId.set(n.nodeId, n);
  const root = nodes.find((n) => !n.parentId) ?? nodes[0];
  const lines: string[] = [];
  const visited = new Set<string>();

  const visitChildren = (node: AXNode, depth: number) => {
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) visit(child, depth);
    }
  };

  const visit = (node: AXNode, depth: number): void => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    const indent = '  '.repeat(depth);
    const role = str(node.role);

    if (node.ignored) return visitChildren(node, depth);
    if (SKIP.has(role)) return;
    if (role === 'RootWebArea' || role === 'WebArea') return visitChildren(node, depth);

    if (LEAF_INTERACTIVE.has(role)) {
      lines.push(indent + describe(node, role, true));
      return;
    }
    if (CONTAINER_INTERACTIVE.has(role)) {
      lines.push(indent + describe(node, role, true));
      return visitChildren(node, depth + 1);
    }
    if (role === 'heading') {
      lines.push(indent + describe(node, role, true));
      return;
    }
    if (IMAGE.has(role)) {
      if (mode === 'full' && str(node.name)) lines.push(indent + describe(node, 'img', true));
      return;
    }
    if (TEXT.has(role)) {
      if (mode === 'full') {
        const t = str(node.name);
        if (t) lines.push(indent + `- text ${quote(t, 200)}` + (node.backendDOMNodeId !== undefined ? ` [ref=${refOf(node.backendDOMNodeId)}]` : ''));
      }
      return;
    }
    const named = str(node.name) !== '';
    if (ALWAYS_KEEP.has(role) || (named && KEEP_IF_NAMED.has(role))) {
      lines.push(indent + describe(node, role, false));
      return visitChildren(node, depth + 1);
    }
    // generic / none / paragraph / div / unnamed containers: transparent.
    return visitChildren(node, depth);
  };

  visit(root, 0);
  return lines;
}

export function renderSnapshot(nodes: AXNode[], opts: SnapshotOptions = {}): SnapshotResult {
  const maxChars = opts.maxChars ?? 15_000;
  let lines = renderLines(nodes, opts.mode ?? 'full');
  if (opts.query) {
    const q = opts.query.toLowerCase();
    lines = lines.filter((l) => l.toLowerCase().includes(q)).map((l) => l.trimStart());
  }
  const totalLines = lines.length;
  const offset = Math.max(0, Math.min(opts.offset ?? 0, totalLines));
  const out: string[] = [];
  let size = 0;
  let i = offset;
  for (; i < totalLines; i++) {
    const l = lines[i];
    if (size + l.length + 1 > maxChars && out.length > 0) break;
    out.push(l);
    size += l.length + 1;
  }
  const truncated = i < totalLines;
  let text = out.join('\n');
  if (totalLines === 0) text = opts.query ? `(no lines match ${JSON.stringify(opts.query)})` : '(empty page)';
  if (truncated) {
    text += `\n... ${totalLines - i} more lines. Call again with offset=${i}, or use query to search.`;
  }
  return { text, totalLines, shownFrom: offset, shownTo: i, truncated };
}
