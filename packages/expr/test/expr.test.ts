import { describe, expect, it } from '@jest/globals';
import { compile, compileTemplate, ExprError, type Scope } from '../src/index.js';

const vars: Record<string, string | number | boolean | null> = {
  'sys:app.id': 'com.apple.Terminal',
  'sys:cpu': 42,
  'media:muted': true,
  '$vars.mode': 'work',
  '$host.locked': false,
  '$self.count': 3,
};
const scope: Scope = (r) => vars[r];

describe('compile', () => {
  const ev = (s: string) => compile(s).evaluate(scope);
  it('evaluates literals and precedence', () => {
    expect(ev('1 + 2 - 4')).toBe(-1);
    expect(ev("'a' + 1 + 2")).toBe('a12');
    expect(ev('true && false || true')).toBe(true);
    expect(ev('!false && !null')).toBe(true);
    expect(ev('(1 + 2) == 3')).toBe(true);
    expect(ev('-3 + 5')).toBe(2);
  });
  it('reads refs and tracks deps', () => {
    const c = compile("sys:app.id == 'com.apple.Terminal' && $self.count >= 3");
    expect(c.evaluate(scope)).toBe(true);
    expect(c.deps).toEqual(['sys:app.id', '$self.count']);
  });
  it('supports the ternary and missing refs', () => {
    expect(ev("media:muted ? 'off' : 'on'")).toBe('off');
    expect(ev('nope:x == null')).toBe(true);
    expect(ev("$vars.mode == 'play' ? 1 : $vars.mode == 'work' ? 2 : 3")).toBe(2);
    expect(ev('$host.locked || sys:cpu > 40')).toBe(true);
  });
  it('compares strings and mixed values', () => {
    expect(ev("'abc' < 'abd'")).toBe(true);
    expect(ev("sys:cpu == '42'")).toBe(true);
    expect(ev('sys:cpu != 41')).toBe(true);
    expect(ev('null < 1')).toBe(false);
  });
  it('rejects calls, bad refs and trailing junk with a position', () => {
    expect(() => compile('foo(1)')).toThrow(ExprError);
    expect(() => compile('1 +')).toThrow(ExprError);
    expect(() => compile('1 2')).toThrow(/unexpected token/);
    expect(() => compile('$nope.x')).toThrow(ExprError);
    expect(() => compile("'abc")).toThrow(/unterminated/);
    try {
      compile('1 + @');
    } catch (e) {
      expect((e as ExprError).pos).toBe(4);
    }
  });
});

describe('compileTemplate', () => {
  it('interpolates expressions', () => {
    const t = compileTemplate("CPU ${sys:cpu}% ${media:muted ? 'muted' : 'live'}");
    expect(t.evaluate(scope)).toBe('CPU 42% muted');
    expect(t.deps).toEqual(['sys:cpu', 'media:muted']);
  });
  it('handles braces in strings, missing values and escapes', () => {
    expect(compileTemplate("${'}'}x").evaluate(scope)).toBe('}x');
    expect(compileTemplate('a${nope:x}b').evaluate(scope)).toBe('ab');
    expect(compileTemplate('\\${raw}').evaluate(scope)).toBe('${raw}');
    expect(compileTemplate('plain').deps).toEqual([]);
  });
  it('reports unterminated holes', () => {
    expect(() => compileTemplate('a ${sys:cpu')).toThrow(ExprError);
    expect(() => compileTemplate('${1 +}')).toThrow(ExprError);
  });
});
