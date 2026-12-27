/** Chord parsing and AppleScript generation for System Events key synthesis. */

export type Modifier = 'command' | 'shift' | 'control' | 'option';

export interface ParsedChord {
  readonly modifiers: readonly Modifier[];
  /** Either a physical key code, or a character for layout-aware `keystroke`. */
  readonly key: { readonly code: number } | { readonly char: string };
}

const MODIFIERS: Readonly<Record<string, Modifier>> = {
  cmd: 'command',
  command: 'command',
  meta: 'command',
  shift: 'shift',
  ctrl: 'control',
  control: 'control',
  alt: 'option',
  opt: 'option',
  option: 'option',
};

const MODIFIER_ORDER: readonly Modifier[] = ['command', 'shift', 'control', 'option'];

/** Physical (ANSI position) key codes for named keys. */
export const KEY_CODES: Readonly<Record<string, number>> = {
  return: 36,
  enter: 76,
  tab: 48,
  space: 49,
  delete: 51,
  backspace: 51,
  escape: 53,
  esc: 53,
  forwarddelete: 117,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  grave: 50,
  minus: 27,
  equal: 24,
  leftbracket: 33,
  rightbracket: 30,
  backslash: 42,
  semicolon: 41,
  quote: 39,
  comma: 43,
  period: 47,
  slash: 44,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
  f13: 105,
  f14: 107,
  f15: 113,
  f16: 106,
  f17: 64,
  f18: 79,
  f19: 80,
  f20: 90,
};

export function parseChord(chord: string): ParsedChord {
  const parts = chord
    .trim()
    .toLowerCase()
    .split('+')
    .map((p) => p.trim());
  // A trailing "+" means the plus key itself ("cmd++").
  if (chord.trim().endsWith('+') && parts[parts.length - 1] === '') {
    parts.pop();
    if (parts[parts.length - 1] === '') parts.pop();
    parts.push('+');
  }
  const keyName = parts.pop();
  if (keyName === undefined || keyName === '') throw new Error(`Empty key chord: "${chord}"`);
  const mods = new Set<Modifier>();
  for (const p of parts) {
    const m = MODIFIERS[p];
    if (m === undefined) throw new Error(`Unknown modifier "${p}" in chord "${chord}"`);
    mods.add(m);
  }
  const modifiers = MODIFIER_ORDER.filter((m) => mods.has(m));
  const code = KEY_CODES[keyName];
  if (code !== undefined) return { modifiers, key: { code } };
  if ([...keyName].length === 1) return { modifiers, key: { char: keyName } };
  throw new Error(`Unknown key "${keyName}" in chord "${chord}"`);
}

export function asString(s: string): string {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The `using {...}` clause, or an empty string. */
function usingClause(mods: readonly Modifier[]): string {
  if (mods.length === 0) return '';
  return ` using {${mods.map((m) => `${m} down`).join(', ')}}`;
}

/** One System Events statement (no `tell`) for a chord. */
export function chordStatement(chord: string): string {
  const p = parseChord(chord);
  const using = usingClause(p.modifiers);
  return 'code' in p.key
    ? `key code ${p.key.code}${using}`
    : `keystroke ${asString(p.key.char)}${using}`;
}

export function chordScript(chord: string): string {
  return `tell application "System Events" to ${chordStatement(chord)}`;
}

/** Multi-line text becomes keystrokes joined by Return key presses. */
export function typeScript(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  const stmts: string[] = [];
  lines.forEach((line, i) => {
    if (i > 0) stmts.push('key code 36');
    if (line.length > 0) stmts.push(`keystroke ${asString(line)}`);
  });
  if (stmts.length === 0) return '';
  return `tell application "System Events"\n${stmts.map((s) => `  ${s}`).join('\n')}\nend tell`;
}
