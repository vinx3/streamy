import { describe, expect, it } from '@jest/globals';
import type { JsonSchema } from '../src/api/types.js';
import { defaultParams, fieldFor, fieldsFor, unwrap } from '../src/model/schema-form.js';

const kind = (s: JsonSchema): string => fieldFor('f', s, false).kind;

describe('form generator: field kinds (spec 3.4)', () => {
  it('maps JSON types to controls', () => {
    expect(kind({ type: 'string' })).toBe('text');
    expect(kind({ type: 'string', enum: ['a', 'b'] })).toBe('select');
    expect(kind({ type: 'number' })).toBe('number');
    expect(kind({ type: 'integer', minimum: 0 })).toBe('number');
    expect(kind({ type: 'number', minimum: 0, maximum: 100 })).toBe('slider');
    expect(kind({ type: 'boolean' })).toBe('switch');
    expect(kind({ type: 'array', items: { type: 'object' }, 'x-streamy': 'steps' })).toBe('steps');
  });

  it('uses x-streamy hints for richer fields', () => {
    expect(kind({ type: 'string', 'x-streamy': 'app' })).toBe('app');
    expect(kind({ type: 'string', 'x-streamy': 'icon' })).toBe('icon');
    expect(kind({ type: 'string', 'x-streamy': 'multiline' })).toBe('multiline');
    const t = fieldFor('f', { type: 'string', 'x-streamy': 'template' }, false);
    expect(t.kind).toBe('template');
    expect(t.hint).toMatch(/\{\{/);
    const h = fieldFor('f', { type: 'string', 'x-streamy': 'hotkey' }, false);
    expect(h.kind).toBe('hotkey');
    expect(h.hint).toMatch(/cmd\+shift\+p/);
  });

  it('falls back to the plain field for unknown hints, and JSON for unknown shapes', () => {
    expect(kind({ type: 'string', 'x-streamy': 'file' })).toBe('text');
    expect(kind({ type: 'object' })).toBe('json');
    expect(kind({ type: 'array', items: { type: 'string' } })).toBe('json');
    expect(kind({ anyOf: [{ type: 'string' }, { type: 'number' }] })).toBe('json');
  });

  it('unwraps nullable unions and const unions', () => {
    expect(unwrap({ anyOf: [{ type: 'string' }, { type: 'null' }] }).type).toBe('string');
    expect(kind({ anyOf: [{ const: 'a' }, { const: 'b' }] })).toBe('select');
  });

  it('marks required fields, uses description as help and title as label', () => {
    const fs = fieldsFor({
      type: 'object',
      properties: {
        toggleMute: { type: 'boolean', description: 'Mute instead of changing level' },
        level: { type: 'integer', minimum: 0, maximum: 100, title: 'Volume level' },
      },
      required: ['level'],
    });
    expect(fs.map((f) => [f.name, f.label, f.required, f.help])).toEqual([
      ['toggleMute', 'Toggle mute', false, 'Mute instead of changing level'],
      ['level', 'Volume level', true, undefined],
    ]);
    expect(fs[1]).toMatchObject({ kind: 'slider', min: 0, max: 100, integer: true, step: 1 });
  });

  it('derives default params from defaults and required fields', () => {
    expect(
      defaultParams({
        type: 'object',
        properties: {
          control: { type: 'string', enum: ['a', 'b'], default: 'b' },
          size: { type: 'string', enum: ['sm', 'lg'] },
          metric: { type: 'string', enum: ['cpu', 'mem'] },
          keys: { type: 'string', 'x-streamy': 'hotkey', minLength: 1 },
          app: { type: 'string', 'x-streamy': 'app' },
          steps: { type: 'array', 'x-streamy': 'steps' },
          on: { type: 'boolean' },
          n: { type: 'number', minimum: 3 },
        },
        required: ['metric', 'keys', 'app', 'steps', 'on', 'n'],
      }),
    ).toEqual({
      control: 'b',
      metric: 'cpu',
      keys: 'cmd+c',
      app: 'com.apple.finder',
      steps: [],
      on: false,
      n: 3,
    });
    expect(defaultParams(undefined)).toEqual({});
  });
});
