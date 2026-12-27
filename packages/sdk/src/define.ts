import type { z } from 'zod';
import type { PluginDefinition, PluginModule } from './types.js';

export const SDK_VERSION = '0.1.0';

const PLUGIN_ID = /^[a-z][a-z0-9-]*$/;

/** Minimal semver range check: exact, `^`, `~`, `>=`, with optional `.x` / missing parts. */
export function satisfiesEngine(range: string, version: string = SDK_VERSION): boolean {
  const parse = (s: string): [number, number, number] => {
    const [a = '0', b = '0', c = '0'] = s.replace(/^[\^~>=v\s]+/, '').split('.');
    const n = (x: string): number => (x === 'x' || x === '*' ? 0 : Number.parseInt(x, 10) || 0);
    return [n(a), n(b), n(c)];
  };
  const cmp = (x: readonly number[], y: readonly number[]): number => {
    for (let i = 0; i < 3; i++) {
      const d = (x[i] ?? 0) - (y[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  const r = range.trim();
  const v = parse(version);
  const base = parse(r);
  if (r.startsWith('>=')) return cmp(v, base) >= 0;
  if (r.startsWith('^')) {
    if (cmp(v, base) < 0) return false;
    if (base[0] > 0) return v[0] === base[0];
    return v[0] === 0 && v[1] === base[1];
  }
  if (r.startsWith('~')) return cmp(v, base) >= 0 && v[0] === base[0] && v[1] === base[1];
  return cmp(v, base) === 0;
}

export function definePlugin<S extends z.ZodType>(def: PluginDefinition<S>): PluginModule {
  if (!PLUGIN_ID.test(def.id)) {
    throw new Error(`Invalid plugin id "${def.id}": use lower-case letters, digits and "-"`);
  }
  if (def.engine !== undefined && !satisfiesEngine(def.engine)) {
    throw new Error(`Plugin "${def.id}" needs @streamy/sdk ${def.engine}, have ${SDK_VERSION}`);
  }
  return Object.freeze({ __streamyPlugin: def as unknown as PluginDefinition });
}

export function isPluginModule(x: unknown): x is PluginModule {
  return typeof x === 'object' && x !== null && '__streamyPlugin' in x;
}
