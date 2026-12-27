// @streamy/expr: the expression subset of spec 4.4. No function calls, no eval, browser-safe.

export type Value = string | number | boolean | null;
export type Scope = (ref: string) => Value | undefined;
export interface Compiled {
  readonly deps: readonly string[];
  evaluate(scope: Scope): Value;
}

export class ExprError extends Error {
  readonly pos: number;
  constructor(pos: number, message: string) {
    super(`${message} (at ${pos})`);
    this.name = 'ExprError';
    this.pos = pos;
  }
}

type Node =
  | { readonly k: 'lit'; readonly v: Value }
  | { readonly k: 'ref'; readonly name: string }
  | { readonly k: 'not'; readonly a: Node }
  | { readonly k: 'bin'; readonly op: string; readonly a: Node; readonly b: Node }
  | { readonly k: 'cond'; readonly c: Node; readonly a: Node; readonly b: Node };

type Tok =
  | { readonly t: 'num'; readonly v: number; readonly pos: number }
  | { readonly t: 'str'; readonly v: string; readonly pos: number }
  | { readonly t: 'word'; readonly v: string; readonly pos: number }
  | { readonly t: 'ref'; readonly v: string; readonly pos: number }
  | { readonly t: 'op'; readonly v: string; readonly pos: number }
  | { readonly t: 'end'; readonly pos: number };

const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isNameStart = (c: string): boolean => /[A-Za-z_]/.test(c);
const isNameChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c);
const isPathChar = (c: string): boolean => /[A-Za-z0-9_.-]/.test(c);

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src.charAt(i);
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++;
    } else if (isDigit(c) || (c === '.' && isDigit(src.charAt(i + 1)))) {
      const s = i;
      while (isDigit(src.charAt(i))) i++;
      if (src.charAt(i) === '.') {
        i++;
        while (isDigit(src.charAt(i))) i++;
      }
      out.push({ t: 'num', v: Number(src.slice(s, i)), pos: s });
    } else if (c === "'") {
      const s = i++;
      let v = '';
      for (;;) {
        if (i >= src.length) throw new ExprError(s, 'unterminated string');
        const d = src.charAt(i++);
        if (d === '\\') {
          const e = src.charAt(i++);
          v += e === 'n' ? '\n' : e === 't' ? '\t' : e;
        } else if (d === "'") break;
        else v += d;
      }
      out.push({ t: 'str', v, pos: s });
    } else if (c === '$') {
      const s = i++;
      while (isPathChar(src.charAt(i))) i++;
      const text = src.slice(s, i);
      if (!/^\$(self|vars|host|device)\.[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(text)) {
        throw new ExprError(s, `bad reference '${text}'`);
      }
      out.push({ t: 'ref', v: text, pos: s });
    } else if (isNameStart(c)) {
      const s = i;
      while (isNameChar(src.charAt(i))) i++;
      const word = src.slice(s, i);
      if (src.charAt(i) === ':' && isPathStart(src.charAt(i + 1))) {
        i++;
        while (isPathChar(src.charAt(i))) i++;
        out.push({ t: 'ref', v: src.slice(s, i), pos: s });
      } else {
        out.push({ t: 'word', v: word, pos: s });
      }
    } else {
      const two = src.slice(i, i + 2);
      if (['||', '&&', '==', '!=', '<=', '>='].includes(two)) {
        out.push({ t: 'op', v: two, pos: i });
        i += 2;
      } else if ('?:!<>+-()'.includes(c)) {
        out.push({ t: 'op', v: c, pos: i });
        i++;
      } else {
        throw new ExprError(i, `unexpected character '${c}'`);
      }
    }
  }
  out.push({ t: 'end', pos: src.length });
  return out;
}

function isPathStart(c: string): boolean {
  return c !== '' && /[A-Za-z0-9_]/.test(c);
}

class Parser {
  private p = 0;
  readonly refs: string[] = [];
  constructor(private readonly toks: readonly Tok[]) {}

  private peek(): Tok {
    return this.toks[this.p] ?? { t: 'end', pos: 0 };
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === 'op' && t.v === v;
  }
  private eat(v: string): boolean {
    if (!this.isOp(v)) return false;
    this.p++;
    return true;
  }

  parseAll(): Node {
    const n = this.expr();
    const t = this.peek();
    if (t.t !== 'end') throw new ExprError(t.pos, 'unexpected token');
    return n;
  }
  private expr(): Node {
    const c = this.or();
    if (!this.eat('?')) return c;
    const a = this.expr();
    if (!this.eat(':')) throw new ExprError(this.peek().pos, "expected ':'");
    const b = this.expr();
    return { k: 'cond', c, a, b };
  }
  private or(): Node {
    let n = this.and();
    while (this.eat('||')) n = { k: 'bin', op: '||', a: n, b: this.and() };
    return n;
  }
  private and(): Node {
    let n = this.not();
    while (this.eat('&&')) n = { k: 'bin', op: '&&', a: n, b: this.not() };
    return n;
  }
  private not(): Node {
    if (this.eat('!')) return { k: 'not', a: this.not() };
    return this.cmp();
  }
  private cmp(): Node {
    const a = this.add();
    for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
      if (this.eat(op)) return { k: 'bin', op, a, b: this.add() };
    }
    return a;
  }
  private add(): Node {
    let n = this.primary();
    for (;;) {
      if (this.eat('+')) n = { k: 'bin', op: '+', a: n, b: this.primary() };
      else if (this.eat('-')) n = { k: 'bin', op: '-', a: n, b: this.primary() };
      else return n;
    }
  }
  private primary(): Node {
    const t = this.peek();
    this.p++;
    switch (t.t) {
      case 'num':
      case 'str':
        return { k: 'lit', v: t.v };
      case 'ref':
        if (!this.refs.includes(t.v)) this.refs.push(t.v);
        return { k: 'ref', name: t.v };
      case 'word':
        if (t.v === 'true') return { k: 'lit', v: true };
        if (t.v === 'false') return { k: 'lit', v: false };
        if (t.v === 'null') return { k: 'lit', v: null };
        throw new ExprError(t.pos, `unknown name '${t.v}' (function calls are not supported)`);
      case 'op':
        if (t.v === '(') {
          const n = this.expr();
          if (!this.eat(')')) throw new ExprError(this.peek().pos, "expected ')'");
          return n;
        }
        if (t.v === '-') {
          const n = this.primary();
          return { k: 'bin', op: '-', a: { k: 'lit', v: 0 }, b: n };
        }
        throw new ExprError(t.pos, `unexpected '${t.v}'`);
      default:
        throw new ExprError(t.pos, 'unexpected end of expression');
    }
  }
}

const truthy = (v: Value): boolean => !(v === null || v === false || v === 0 || v === '');
const num = (v: Value): number => {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null) return 0;
  const n = Number(v);
  return Number.isNaN(n) ? NaN : n;
};
const str = (v: Value): string => (v === null ? '' : String(v));

function compare(op: string, a: Value, b: Value): boolean {
  if (op === '==' || op === '!=') {
    const eq = a === b || (typeof a !== typeof b && a !== null && b !== null && looseEq(a, b));
    return op === '==' ? eq : !eq;
  }
  if (a === null || b === null) return false;
  if (typeof a === 'string' && typeof b === 'string') {
    return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
  }
  const x = num(a);
  const y = num(b);
  return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
}
function looseEq(a: Value, b: Value): boolean {
  if (typeof a === 'boolean' || typeof b === 'boolean') return false;
  return num(a) === num(b);
}

function run(n: Node, scope: Scope): Value {
  switch (n.k) {
    case 'lit':
      return n.v;
    case 'ref':
      return scope(n.name) ?? null;
    case 'not':
      return !truthy(run(n.a, scope));
    case 'cond':
      return truthy(run(n.c, scope)) ? run(n.a, scope) : run(n.b, scope);
    case 'bin': {
      if (n.op === '||') {
        const a = run(n.a, scope);
        return truthy(a) ? a : run(n.b, scope);
      }
      if (n.op === '&&') {
        const a = run(n.a, scope);
        return truthy(a) ? run(n.b, scope) : a;
      }
      const a = run(n.a, scope);
      const b = run(n.b, scope);
      if (n.op === '+') {
        return typeof a === 'string' || typeof b === 'string' ? str(a) + str(b) : num(a) + num(b);
      }
      if (n.op === '-') return num(a) - num(b);
      return compare(n.op, a, b);
    }
  }
}

function build(root: Node, deps: readonly string[]): Compiled {
  return { deps, evaluate: (scope) => run(root, scope) };
}

/** Compile one expression. Throws `ExprError { pos, message }`. */
export function compile(source: string): Compiled {
  const parser = new Parser(tokenize(source));
  const root = parser.parseAll();
  return build(root, parser.refs);
}

/**
 * Compile a template such as `"CPU ${sys:cpu}%"`. Each `${...}` holds an expression; `\${`
 * yields a literal `${`. Missing values render as the empty string. The result is a string.
 */
export function compileTemplate(source: string): Compiled {
  type Part = string | Compiled;
  const parts: Part[] = [];
  const deps: string[] = [];
  let lit = '';
  let i = 0;
  while (i < source.length) {
    if (source.startsWith('\\${', i)) {
      lit += '${';
      i += 3;
    } else if (source.startsWith('${', i)) {
      const start = i + 2;
      let j = start;
      let quoted = false;
      while (j < source.length && (quoted || source.charAt(j) !== '}')) {
        if (source.charAt(j) === "'") quoted = !quoted;
        else if (quoted && source.charAt(j) === '\\') j++;
        j++;
      }
      if (j >= source.length) throw new ExprError(i, "unterminated '${'");
      let inner: Compiled;
      try {
        inner = compile(source.slice(start, j));
      } catch (e) {
        if (e instanceof ExprError)
          throw new ExprError(start + e.pos, e.message.replace(/ \(at \d+\)$/, ''));
        throw e;
      }
      if (lit) parts.push(lit);
      lit = '';
      parts.push(inner);
      for (const d of inner.deps) if (!deps.includes(d)) deps.push(d);
      i = j + 1;
    } else {
      lit += source.charAt(i++);
    }
  }
  if (lit) parts.push(lit);
  return {
    deps,
    evaluate: (scope) =>
      parts.map((p) => (typeof p === 'string' ? p : str(p.evaluate(scope)))).join(''),
  };
}
