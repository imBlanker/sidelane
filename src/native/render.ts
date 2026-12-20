/**
 * Render a host's normalized accessibility tree into compact text with short refs (w1, w2, ...).
 * Only content inside documents/windows' client areas is rendered and actionable: window chrome
 * (title-bar buttons such as Close) is never exposed to the agent.
 */
import { WINDOW_CONTROL_NAMES, type NativeNodeWithStates, type NodeRole } from './protocol.js';

export interface RefTarget {
  path: string;
  objectId?: string;
  role: NodeRole;
  name: string;
  /** Label shown to the agent (also used by the reserved-action check). */
  label: string;
  editable: boolean;
  protectedText: boolean;
  readonly: boolean;
}

export interface NativeRender {
  text: string;
  refs: Map<string, RefTarget>;
  totalLines: number;
  truncated: boolean;
}

const EDITABLE = new Set<NodeRole>(['textbox', 'combobox']);
const ACTIONABLE = new Set<NodeRole>(['button', 'link', 'checkbox', 'radio', 'listitem', 'menuitem', 'tab', 'treeitem', 'slider']);
/** Texts that are placeholders/decoration, not labels. */
const NOT_A_LABEL = /^(\*|请输入|请选择|选择|必填|非必填|:|：)$/;
const PLACEHOLDER = /^(请输入|请选择)/;

function q(s: string, max = 100): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return JSON.stringify(t.length > max ? t.slice(0, max - 1) + '…' : t);
}

function isUnder(path: string, ancestor: string): boolean {
  return ancestor === '' || path === ancestor || path.startsWith(ancestor + '.');
}

export function renderNative(
  nodes: NativeNodeWithStates[],
  opts: { query?: string; offset?: number; maxChars?: number } = {},
): NativeRender {
  const refs = new Map<string, RefTarget>();
  const lines: string[] = [];
  const docs: string[] = [];
  let lastLabel = '';
  let placeholder = '';
  let n = 0;
  // Hosts that do not report documents (plain native apps) are rendered from the root.
  const hasDocuments = nodes.some((x) => x.role === 'document');

  for (const node of nodes) {
    while (docs.length && !isUnder(node.ref, docs[docs.length - 1])) docs.pop();
    const st = node.states;
    if (st.invisible || st.chrome) continue;
    if (node.role === 'document') {
      docs.push(node.ref);
      if (node.name) lines.push(`${'  '.repeat(docs.length - 1)}- page ${q(node.name)}`);
      lastLabel = '';
      continue;
    }
    if (hasDocuments && docs.length === 0) continue; // outside page content: window chrome
    const indent = '  '.repeat(Math.max(docs.length, 1));
    const flags: string[] = [];
    if (st.offscreen) flags.push('offscreen');
    if (st.checked) flags.push('checked');
    if (st.selected) flags.push('selected');
    const add = (kind: string, label: string, target: Pick<RefTarget, 'editable' | 'protectedText' | 'readonly'>, extra = '') => {
      const ref = `w${++n}`;
      refs.set(ref, { path: node.ref, objectId: node.objectId, role: node.role, name: node.name, label, ...target });
      const f = [...flags, `ref=${ref}`].map((x) => ` [${x}]`).join('');
      lines.push(`${indent}- ${kind}${label ? ' ' + q(label) : ''}${extra}${f}`);
    };

    if (EDITABLE.has(node.role)) {
      const label = node.name || lastLabel;
      const ro = !!(st.readonly || st.disabled);
      const prot = !!st.protected;
      if (ro) flags.push('readonly: tap the nearby 选择/picker instead');
      if (prot) flags.push('password');
      if (st.internallyFocused) flags.push('internally focused');
      const val = prot ? '' : node.value;
      const extra = `${val ? ` value=${q(val, 60)}` : ''}${!val && placeholder ? ` placeholder=${q(placeholder)}` : ''}`;
      add(node.role === 'combobox' ? 'combobox' : 'textbox', label, { editable: true, protectedText: prot, readonly: ro }, extra);
      placeholder = '';
      continue;
    }
    if (st.disabled) flags.push('disabled');
    if (ACTIONABLE.has(node.role) && node.name) {
      if (WINDOW_CONTROL_NAMES.test(node.name.trim()) && !hasDocuments) continue;
      add(node.role, node.name, { editable: false, protectedText: false, readonly: false });
      continue;
    }
    if (node.role === 'text' && node.name.trim()) {
      const t = node.name.trim();
      if (PLACEHOLDER.test(t)) placeholder = t;
      else if (!NOT_A_LABEL.test(t)) lastLabel = t;
      add('text', t, { editable: false, protectedText: false, readonly: false });
      continue;
    }
    if (node.role === 'img' && node.name) {
      add('img', node.name, { editable: false, protectedText: false, readonly: false });
    }
  }

  let shown = lines;
  if (opts.query) {
    const needle = opts.query.toLowerCase();
    shown = lines.filter((l) => l.toLowerCase().includes(needle)).map((l) => l.trimStart());
  }
  const maxChars = opts.maxChars ?? 15_000;
  const offset = Math.max(0, Math.min(opts.offset ?? 0, shown.length));
  const out: string[] = [];
  let size = 0;
  let i = offset;
  for (; i < shown.length; i++) {
    if (size + shown[i].length + 1 > maxChars && out.length) break;
    out.push(shown[i]);
    size += shown[i].length + 1;
  }
  let text = out.join('\n') || (opts.query ? `(no lines match ${JSON.stringify(opts.query)})` : '(nothing readable)');
  const truncated = i < shown.length;
  if (truncated) text += `\n... ${shown.length - i} more lines. Call again with offset=${i}, or use query.`;
  return { text, refs, totalLines: shown.length, truncated };
}
