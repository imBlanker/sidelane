import { describe, expect, it } from 'vitest';
import { parseRef, renderSnapshot, type AXNode } from '../../src/browser/snapshot.js';

let seq = 0;
function n(role: string, name = '', children: AXNode[] = [], extra: Partial<AXNode> = {}): AXNode & { kids: AXNode[] } {
  seq++;
  return {
    nodeId: String(seq),
    role: { type: 'role', value: role },
    name: name ? { type: 'computedString', value: name } : undefined,
    backendDOMNodeId: 100 + seq,
    childIds: children.map((c) => c.nodeId),
    ...extra,
    kids: children,
  };
}

/** Flatten a tree built with n() into the CDP flat node list (with parentId). */
function flat(root: AXNode & { kids: AXNode[] }): AXNode[] {
  const out: AXNode[] = [];
  const walk = (node: AXNode & { kids?: AXNode[] }, parent?: string) => {
    const { kids, ...rest } = node as AXNode & { kids?: AXNode[] };
    out.push({ ...rest, parentId: parent });
    for (const k of kids ?? []) walk(k as AXNode & { kids?: AXNode[] }, node.nodeId);
  };
  walk(root);
  return out;
}

function page() {
  seq = 0;
  return flat(
    n('RootWebArea', 'Shop', [
      n('heading', 'Cart', [n('StaticText', 'Cart')], { properties: [{ name: 'level', value: { value: 1 } }] }),
      n('generic', '', [
        n('textbox', 'Name', [n('StaticText', 'Alice')], { value: { value: 'Alice' } }),
        n('button', 'Save', [n('StaticText', 'Save', [n('InlineTextBox', 'Save')])]),
        n('generic', '', [n('StaticText', '  Free   shipping ')]),
        n('checkbox', 'Gift wrap', [], { properties: [{ name: 'checked', value: { value: 'true' } }] }),
      ]),
      n('button', 'Hidden', [], { ignored: true }),
      n('combobox', 'Size', [n('MenuListPopup', '', [n('option', 'S'), n('option', 'M', [], { properties: [{ name: 'selected', value: { value: true } }] })])]),
      n('dialog', 'Confirm', [n('button', 'OK')]),
    ]),
  );
}

describe('snapshot', () => {
  it('renders a compact tree with refs', () => {
    const { text, totalLines, truncated } = renderSnapshot(page());
    expect(truncated).toBe(false);
    expect(text).toContain('- heading "Cart" [level=1] [ref=e102]');
    expect(text).toContain('- textbox "Name" value="Alice" [ref=e');
    expect(text).toContain('- button "Save" [ref=e');
    expect(text).toContain('- text "Free shipping" [ref=e');
    expect(text).toContain('- checkbox "Gift wrap" [checked] [ref=e');
    expect(text).toContain('- combobox "Size" [ref=e');
    expect(text).toContain('  - option "M" [selected] [ref=e');
    expect(text).toContain('- dialog "Confirm"\n  - button "OK" [ref=e');
    // children of leaf-interactive nodes and inline boxes are not repeated
    expect(text.match(/Save/g)?.length).toBe(1);
    expect(text).not.toContain('Hidden');
    expect(totalLines).toBe(text.split('\n').length);
  });

  it('interactive mode drops plain text', () => {
    const { text } = renderSnapshot(page(), { mode: 'interactive' });
    expect(text).not.toContain('Free shipping');
    expect(text).toContain('button "Save"');
  });

  it('filters by query', () => {
    const { text } = renderSnapshot(page(), { query: 'save' });
    expect(text).toMatch(/^- button "Save" \[ref=e\d+\]$/);
    expect(renderSnapshot(page(), { query: 'zzz' }).text).toMatch(/no lines match/);
  });

  it('paginates by characters', () => {
    const r1 = renderSnapshot(page(), { maxChars: 80 });
    expect(r1.truncated).toBe(true);
    expect(r1.text).toMatch(/Call again with offset=\d+/);
    const r2 = renderSnapshot(page(), { maxChars: 80, offset: r1.shownTo });
    expect(r2.shownFrom).toBe(r1.shownTo);
  });

  it('parses refs', () => {
    expect(parseRef('e42')).toBe(42);
    expect(parseRef(' e7 ')).toBe(7);
    expect(() => parseRef('42')).toThrow(/Invalid ref/);
  });
});
