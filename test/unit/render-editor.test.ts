import { expect, it } from 'vitest';
import { renderNative } from '../../src/native/render.js';

it('marks internal editor focus without changing identity or collapsing ordinary nested fields', () => {
  const editor = { ref: '1', objectId: '/editor', depth: 1, role: 'textbox', name: '群聊', value: '' } as const;
  const { text, refs } = renderNative([
    { ...editor, states: { internallyFocused: true } },
    { ...editor, ref: '1.0', depth: 2, objectId: undefined, name: 'Other', states: {} },
  ]);
  expect(text).toBe('  - textbox "群聊" [internally focused] [ref=w1]\n  - textbox "Other" [ref=w2]');
  expect(refs.get('w1')).toMatchObject({ path: '1', objectId: '/editor', name: '群聊', editable: true });
  expect(refs.get('w2')?.path).toBe('1.0');
});
