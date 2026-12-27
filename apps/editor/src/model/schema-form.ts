// From a catalog `paramsSchema` to a list of form fields (editor spec 3.4). Pure, so the mapping
// for every field kind is unit-tested; the React side only renders `FieldSpec`s.
import type { Json } from '@streamy/types';
import type { JsonSchema } from '../api/types.js';

export type FieldKind =
  | 'text'
  | 'select'
  | 'number'
  | 'slider'
  | 'switch'
  | 'steps'
  | 'page'
  | 'app'
  | 'icon'
  | 'multiline'
  | 'template'
  | 'hotkey'
  | 'json';

export interface FieldSpec {
  readonly name: string;
  readonly kind: FieldKind;
  readonly label: string;
  readonly required: boolean;
  readonly help?: string;
  /** Hint line under hotkey and template fields. */
  readonly hint?: string;
  readonly options?: readonly Json[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly integer?: boolean;
  readonly default?: Json;
  readonly schema: JsonSchema;
  /** For `page` fields: the sibling param the picker also writes (the target's profile). */
  readonly profileField?: string;
}

const HINTS: Readonly<Record<string, string>> = {
  hotkey: 'Modifiers joined with +, for example cmd+shift+p, ctrl+grave, f5',
  template: 'Supports {{ expressions }}, e.g. {{ sys:cpu }}%',
};

/** `anyOf: [X, {type: null}]` and friends collapse to X. */
export function unwrap(schema: JsonSchema): JsonSchema {
  const alts = schema.anyOf ?? schema.oneOf;
  if (!alts) return schema;
  const real = alts.filter((s) => s.type !== 'null');
  if (real.length === 1 && real[0]) {
    const rest: Record<string, unknown> = { ...schema };
    delete rest['anyOf'];
    delete rest['oneOf'];
    return { ...(rest as JsonSchema), ...unwrap(real[0]) };
  }
  // A union of string constants is an enum.
  if (real.every((s) => s.const !== undefined)) {
    return {
      ...schema,
      anyOf: undefined,
      oneOf: undefined,
      enum: real.map((s) => s.const as Json),
    };
  }
  return schema;
}

export function humanize(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function fieldFor(name: string, raw: JsonSchema, required: boolean): FieldSpec {
  const s = unwrap(raw);
  const hint = s['x-streamy'];
  const base = {
    name,
    label: s.title ?? humanize(name),
    required,
    schema: s,
    ...(s.description !== undefined ? { help: s.description } : {}),
    ...(s.default !== undefined ? { default: s.default } : {}),
  };
  if (s.type === 'array' && hint === 'steps') return { ...base, kind: 'steps' };
  if (s.type === 'string' || s.type === undefined) {
    if (s.enum && s.enum.length > 0) return { ...base, kind: 'select', options: s.enum };
    if (s.type === 'string') {
      if (s['x-streamy-template'] === true && hint !== 'hotkey') {
        const kind = hint === 'multiline' ? 'multiline' : 'template';
        return { ...base, kind, hint: HINTS['template'] ?? '' };
      }
      switch (hint) {
        case 'page':
          return { ...base, kind: 'page' };
        case 'app':
        case 'icon':
        case 'multiline':
          return { ...base, kind: hint };
        case 'template':
        case 'hotkey':
          return { ...base, kind: hint, hint: HINTS[hint] ?? '' };
        default:
          return { ...base, kind: 'text' };
      }
    }
  }
  if (s.type === 'number' || s.type === 'integer') {
    const integer = s.type === 'integer';
    const bounds = {
      ...(s.minimum !== undefined ? { min: s.minimum } : {}),
      ...(s.maximum !== undefined ? { max: s.maximum } : {}),
      step: s.multipleOf ?? (integer ? 1 : undefined),
      integer,
    };
    const kind = s.minimum !== undefined && s.maximum !== undefined ? 'slider' : 'number';
    return { ...base, ...bounds, kind };
  }
  if (s.type === 'boolean') return { ...base, kind: 'switch' };
  return { ...base, kind: 'json' };
}

export function fieldsFor(schema: JsonSchema | undefined): FieldSpec[] {
  if (!schema?.properties) return [];
  const req = new Set(schema.required ?? []);
  const all = Object.entries(schema.properties).map(([name, s]) =>
    fieldFor(name, s, req.has(name)),
  );
  // A page picker writes its target's profile too, so the profile param gets no field of its own.
  const page = all.find((f) => f.kind === 'page');
  if (!page || !schema.properties['profile']) return all;
  return all
    .filter((f) => f.name !== 'profile')
    .map((f) => (f === page ? { ...f, profileField: 'profile' } : f));
}

/** Values that satisfy a required string field with no default, so a dropped key is valid. */
const SAMPLES: Readonly<Record<string, string>> = {
  hotkey: 'cmd+c',
  app: 'com.apple.finder',
  url: 'https://example.com',
  multiline: 'echo hello',
  template: 'Hello',
};

/** Params for a freshly dropped key: schema defaults, plus a value for required fields. */
export function defaultParams(schema: JsonSchema | undefined): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const f of fieldsFor(schema)) {
    if (f.default !== undefined) {
      out[f.name] = f.default;
      continue;
    }
    if (!f.required) continue;
    switch (f.kind) {
      case 'select':
        if (f.options?.[0] !== undefined) out[f.name] = f.options[0];
        break;
      case 'switch':
        out[f.name] = false;
        break;
      case 'number':
      case 'slider':
        out[f.name] = f.min ?? 0;
        break;
      case 'steps':
        // A list that must not be empty starts with one harmless step.
        out[f.name] = (f.schema['minItems'] as number | undefined) ? [{ delay: 250 }] : [];
        break;
      case 'json':
        break;
      default: {
        const hint = f.schema['x-streamy'];
        out[f.name] =
          SAMPLES[typeof hint === 'string' ? hint : ''] ??
          SAMPLES[f.name] ??
          SAMPLES[f.kind] ??
          f.name;
      }
    }
  }
  return out;
}

/** Parse a number field's text; empty clears it. Integers round. */
export function parseNumber(text: string, integer: boolean): number | undefined {
  if (text.trim() === '') return undefined;
  const n = Number(text);
  if (!Number.isFinite(n)) return undefined;
  return integer ? Math.round(n) : n;
}
