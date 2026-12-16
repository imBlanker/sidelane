/** Key definitions for CDP Input.dispatchKeyEvent. */

export interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  /** Text produced by the key (makes Chrome emit keypress / insert text). */
  text?: string;
}

const KEYS: Record<string, KeyDef> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

const ALIASES: Record<string, string> = {
  return: 'Enter',
  esc: 'Escape',
  ' ': 'Space',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  del: 'Delete',
};

export const SUPPORTED_KEYS = Object.keys(KEYS);

export function keyDef(name: string): KeyDef {
  const direct = KEYS[name];
  if (direct) return direct;
  const lower = name.toLowerCase();
  const alias = ALIASES[lower];
  if (alias) return KEYS[alias];
  const ci = SUPPORTED_KEYS.find((k) => k.toLowerCase() === lower);
  if (ci) return KEYS[ci];
  throw new Error(`Unsupported key ${JSON.stringify(name)}. Supported: ${SUPPORTED_KEYS.join(', ')}`);
}

/** CDP params for keyDown + keyUp of a single key. */
export function keyEvents(def: KeyDef): Array<Record<string, unknown>> {
  const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode };
  return [
    def.text ? { type: 'keyDown', ...base, text: def.text, unmodifiedText: def.text } : { type: 'rawKeyDown', ...base },
    { type: 'keyUp', ...base },
  ];
}
