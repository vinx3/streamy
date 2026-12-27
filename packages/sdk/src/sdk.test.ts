import { describe, expect, it } from '@jest/globals';
import { z } from 'zod';
import {
  Badge,
  Canvas,
  Clock,
  Fragment,
  Label,
  Tile,
  Value,
  definePlugin,
  field,
  flattenChildren,
  getCanvasDraw,
  isPluginModule,
  satisfiesEngine,
  timerId,
  type DeviceTimer,
} from './index.js';
import { jsx, jsxs } from './jsx-runtime.js';

describe('definePlugin', () => {
  it('wraps and freezes the definition', () => {
    const m = definePlugin({
      id: 'git',
      name: 'Git',
      version: '0.1.0',
      engine: '^0.1',
      setup: () => {},
    });
    expect(isPluginModule(m)).toBe(true);
    expect(m.__streamyPlugin.id).toBe('git');
    expect(Object.isFrozen(m)).toBe(true);
  });
  it('rejects bad ids and engines', () => {
    expect(() => definePlugin({ id: 'Bad.Id', name: 'x', version: '1', setup: () => {} })).toThrow(
      /Invalid plugin id/,
    );
    expect(() =>
      definePlugin({ id: 'x', name: 'x', version: '1', engine: '^1.0', setup: () => {} }),
    ).toThrow(/needs @streamy\/sdk/);
  });
  it('semver ranges', () => {
    expect(satisfiesEngine('^0.1', '0.1.5')).toBe(true);
    expect(satisfiesEngine('^0.1', '0.2.0')).toBe(false);
    expect(satisfiesEngine('>=0.1.0', '0.3.0')).toBe(true);
    expect(satisfiesEngine('~0.1.2', '0.1.1')).toBe(false);
    expect(satisfiesEngine('0.1.0', '0.1.0')).toBe(true);
  });
});

describe('field hints', () => {
  it('surface in JSON schema', () => {
    const schema = z.object({
      repo: field.file().describe('Repository folder'),
      t: field.text({ template: true }),
    });
    const js = z.toJSONSchema(schema) as { properties: Record<string, Record<string, unknown>> };
    expect(js.properties['repo']?.['x-streamy-field']).toBe('file');
    expect(js.properties['repo']?.['description']).toBe('Repository folder');
    expect(js.properties['t']?.['x-streamy-template']).toBe(true);
  });
});

describe('elements', () => {
  it('builders produce the element tree and drop falsy children', () => {
    const el = Tile({
      tone: 'amber',
      children: [
        Label({ children: 'Hi' }),
        false,
        null,
        Value({ children: ['4', '2'], size: 'sm' }),
      ],
    });
    expect(el.type).toBe('Tile');
    expect(el.props).toEqual({ tone: 'amber' });
    expect(el.children.map((c) => c.type)).toEqual(['Label', 'Value']);
    expect(el.children[1]?.props).toEqual({ size: 'sm', text: '42' });
  });
  it('jsx runtime calls components and inlines fragments', () => {
    const el = jsxs(Tile, {
      children: [
        jsx(Badge, { children: '+1' }),
        jsx(Fragment, { children: [jsx(Clock, { format: '%H:%M' }), jsx(Clock, {})] }),
      ],
    });
    expect(el.children.map((c) => c.type)).toEqual(['Badge', 'Clock', 'Clock']);
    expect(flattenChildren(['a', [false, 'b']])).toEqual(['a', 'b']);
  });
  it('canvas keeps its draw callback out of the JSON props', () => {
    const draw = (): void => {};
    const el = Canvas({ cacheKey: 'k', draw });
    expect(el.props).toEqual({ cacheKey: 'k' });
    expect(getCanvasDraw(el)).toBe(draw);
  });
  it('timer ids', () => {
    const t = { id: 3 } as unknown as DeviceTimer;
    expect(timerId(t)).toBe(3);
    expect(timerId(undefined)).toBeUndefined();
  });
});
