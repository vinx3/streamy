import { definePlugin, type PluginModule } from '@streamy/sdk';
import { cpus, totalmem } from 'node:os';
import { CoreSettings, registerActions } from './actions.js';
import { caffeinatePlugin } from './caffeinate.js';
import { StatsSampler, type StatsSources } from './stats.js';
import { registerTiles } from './tiles.js';
import { describeError } from './util.js';

export const corePlugin: PluginModule = definePlugin({
  id: 'core',
  name: 'Core',
  version: '0.1.0',
  engine: '^0.1',
  settings: CoreSettings,
  setup(ctx) {
    registerActions(ctx);
    registerTiles(ctx);
  },
});

/** Published variables live in their own namespaces (`sys:`, `media:`, `host:`), spec 4.6. */
export const sysPlugin: PluginModule = definePlugin({
  id: 'sys',
  name: 'System variables',
  version: '0.1.0',
  engine: '^0.1',
  setup(ctx) {
    ctx.vars.define({
      'app.id': { title: 'Frontmost app bundle id', type: 'string', initial: '' },
      'app.name': { title: 'Frontmost app name', type: 'string', initial: '' },
      cpu: { title: 'CPU load %', type: 'number', initial: 0 },
      mem: { title: 'Memory used %', type: 'number', initial: 0 },
      battery: { title: 'Battery %', type: 'number', initial: 100 },
      net: { title: 'Network bytes per second', type: 'number', initial: 0 },
    });
    const front = ctx.mac.frontmost();
    if (front) {
      ctx.vars.set('app.id', front.bundleId);
      ctx.vars.set('app.name', front.name);
    }
    const sub = ctx.mac.onFrontmost((a) => {
      ctx.vars.set('app.id', a.bundleId);
      ctx.vars.set('app.name', a.name);
    });
    ctx.onDispose(() => sub.dispose());

    const sources: StatsSources = {
      cpus: () => {
        let idle = 0;
        let total = 0;
        for (const c of cpus()) {
          idle += c.times.idle;
          total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
        }
        return { idle, total };
      },
      totalMem: totalmem,
      exec: (cmd) => ctx.exec(cmd, { timeoutMs: 3000 }),
      nowMs: Date.now,
    };
    const sampler = new StatsSampler(sources);
    ctx.every(1000, async () => {
      try {
        const s = await sampler.sample();
        if (s.cpu !== undefined) ctx.vars.set('cpu', Math.round(s.cpu));
        if (s.mem !== undefined) ctx.vars.set('mem', Math.round(s.mem));
        if (s.net !== undefined) ctx.vars.set('net', Math.round(s.net));
      } catch (e) {
        ctx.log.debug('stats sample failed', { error: describeError(e) });
      }
    });
    ctx.every(30_000, async () => {
      const b = await sampler.battery().catch(() => undefined);
      if (b) ctx.vars.set('battery', b.percent);
    });
  },
});

export const mediaPlugin: PluginModule = definePlugin({
  id: 'media',
  name: 'Media variables',
  version: '0.1.0',
  engine: '^0.1',
  setup(ctx) {
    ctx.vars.define({
      volume: { title: 'Output volume %', type: 'number', initial: 0 },
      muted: { title: 'Output muted', type: 'boolean', initial: false },
    });
    ctx.every(1500, async () => {
      try {
        const v = await ctx.mac.volume();
        ctx.vars.set('volume', v.level);
        ctx.vars.set('muted', v.muted);
      } catch (e) {
        ctx.log.debug('volume poll failed', { error: describeError(e) });
      }
    });
  },
});

/** `host:locked` is set by the daemon from the session events of the bridge. */
export const hostPlugin: PluginModule = definePlugin({
  id: 'host',
  name: 'Host variables',
  version: '0.1.0',
  engine: '^0.1',
  setup(ctx) {
    ctx.vars.define({ locked: { title: 'Screen locked', type: 'boolean', initial: false } });
  },
});

/** Loaded by the daemon whenever `plugins:` lists `core`. */
export const builtinPlugins: readonly PluginModule[] = [
  corePlugin,
  sysPlugin,
  mediaPlugin,
  hostPlugin,
  caffeinatePlugin,
];
