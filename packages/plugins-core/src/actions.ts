import { compile } from '@streamy/expr';
import {
  field,
  type ActionStep,
  type ActionResult,
  type Invocation,
  type JsonObject,
  type MacApi,
  type PluginContext,
} from '@streamy/sdk';
import { z } from 'zod';
import { fail, guard, ok, sleep } from './util.js';

export const CoreSettings = z.object({ shell: z.boolean().default(false) });
export type CoreSettingsT = z.infer<typeof CoreSettings>;

export const MediaParams = z.object({
  control: z.enum(['playPause', 'next', 'prev']).default('playPause'),
});
export const VolumeParams = z.object({
  delta: z.number().min(-100).max(100).optional(),
  level: z.number().min(0).max(100).optional(),
  toggleMute: z.boolean().optional(),
});
export const BrightnessParams = z
  .object({
    step: z.number().min(-100).max(100).optional(),
    level: z.number().min(0).max(100).optional(),
  })
  .refine((p) => (p.step === undefined) !== (p.level === undefined), {
    message: 'Give exactly one of step or level',
  });

export async function applyVolume(mac: MacApi, p: z.infer<typeof VolumeParams>): Promise<void> {
  if (p.level !== undefined) await mac.setVolume({ level: p.level });
  else if (p.delta !== undefined) await mac.setVolume({ delta: p.delta });
  if (p.toggleMute === true) await mac.setVolume({ muted: 'toggle' });
  if (p.level === undefined && p.delta === undefined && p.toggleMute === undefined) {
    await mac.setVolume({ muted: 'toggle' });
  }
}

const withScheme = (u: string): string =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^(mailto|tel|file):/i.test(u) ? u : `https://${u}`;

/** An invocation whose signal also fires on `extra`, keeping every other member. */
function withSignal(inv: Invocation, signals: readonly AbortSignal[]): Invocation {
  return Object.create(inv, {
    signal: { value: AbortSignal.any([inv.signal, ...signals]), enumerable: true },
  }) as Invocation;
}

const StepList = z.array(
  z.custom<ActionStep>((v) => typeof v === 'object' && v !== null && !Array.isArray(v), {
    message: 'Expected an action step object',
  }),
);

export function registerActions(ctx: PluginContext<CoreSettingsT>): void {
  ctx.action({
    id: 'launch',
    title: 'Launch app',
    description: 'Launch or focus an app by bundle id',
    icon: 'lucide:app-window',
    params: z.object({ app: field.app().min(1) }),
    face: (p) => ({ icon: `app:${p.app}` }),
    run: (p) => guard(() => ctx.mac.launch(p.app)),
  });

  ctx.action({
    id: 'url',
    title: 'Open URL',
    icon: 'lucide:globe',
    params: z.object({ url: z.string().min(1), app: field.app().optional() }),
    face: () => ({ icon: 'lucide:globe', label: 'URL' }),
    run: (p) => guard(() => ctx.mac.openUrl(withScheme(p.url), p.app ? { app: p.app } : undefined)),
  });

  ctx.action({
    id: 'hotkey',
    title: 'Hotkey',
    description: 'Press a key chord, e.g. cmd+shift+p. A list is a sequence.',
    icon: 'lucide:command',
    params: z.object({
      keys: z.union([field.hotkey().min(1), z.array(field.hotkey().min(1)).min(1)]),
    }),
    face: (p) => ({
      icon: 'lucide:command',
      label: (Array.isArray(p.keys) ? p.keys[0] : p.keys) ?? 'Keys',
    }),
    run: (p, inv) =>
      guard(async () => {
        for (const chord of Array.isArray(p.keys) ? p.keys : [p.keys]) {
          if (inv.signal.aborted) return fail('Cancelled');
          await ctx.mac.sendKeys(chord);
        }
      }),
  });

  ctx.action({
    id: 'type',
    title: 'Type text',
    icon: 'lucide:keyboard',
    params: z.object({ text: field.text({ multiline: true, template: true }) }),
    face: () => ({ icon: 'lucide:keyboard', label: 'Type' }),
    run: (p) => guard(() => ctx.mac.typeText(p.text)),
  });

  ctx.action({
    id: 'shell',
    title: 'Shell command',
    description: 'Runs through zsh -lc. Off unless settings.core.shell is true.',
    icon: 'lucide:terminal',
    timeoutMs: 120_000,
    params: z.object({
      run: field.text({ multiline: true, template: true }).min(1),
      cwd: field.file().optional(),
      timeoutSec: z.number().positive().max(3600).optional(),
      showOutput: z.boolean().optional(),
    }),
    face: () => ({ icon: 'lucide:terminal', label: 'Shell' }),
    async run(p, inv) {
      if (!ctx.settings.get().shell) {
        return fail('Shell actions are off (settings.core.shell)');
      }
      const res = await ctx.exec(p.run, {
        ...(p.cwd ? { cwd: p.cwd } : {}),
        timeoutMs: (p.timeoutSec ?? 30) * 1000,
        signal: inv.signal,
      });
      if (res.timedOut) return fail('Timed out');
      const text = (res.code === 0 ? res.stdout : res.stderr || res.stdout).trim();
      const last =
        text
          .split('\n')
          .filter((l) => l.trim() !== '')
          .pop() ?? '';
      if (res.code !== 0) return fail(last || `Exit ${res.code}`);
      return ok(p.showOutput && last ? last.slice(0, 80) : undefined);
    },
  });

  ctx.action({
    id: 'media',
    title: 'Media',
    icon: 'lucide:play',
    params: MediaParams,
    face: (p) => ({ icon: MEDIA_ICON[p.control] }),
    run: (p) => guard(() => ctx.mac.media(p.control)),
  });

  ctx.action({
    id: 'volume',
    title: 'Volume',
    icon: 'lucide:volume-2',
    params: VolumeParams,
    face: () => ({ icon: 'lucide:volume-2', label: 'Sound' }),
    run: (p) => guard(() => applyVolume(ctx.mac, p)),
  });

  ctx.action({
    id: 'multi',
    title: 'Multi-action',
    description: 'Run steps in order; stops at the first error unless onError is continue.',
    icon: 'lucide:layers',
    timeoutMs: 600_000,
    params: z.object({ steps: StepList.min(1).meta({ 'x-streamy-field': 'steps' }) }),
    face: () => ({ icon: 'lucide:layers', label: 'Multi' }),
    run: (p, inv) => runSteps(ctx, p.steps, inv, 0),
  });

  // Device-local actions: the daemon lowers them (see lowerLocalAction). Run on the host only
  // when invoked from the editor or the CLI, where there is nothing local to run.
  ctx.action({
    id: 'nav',
    title: 'Navigate',
    icon: 'lucide:layout-grid',
    params: z
      .object({
        // The editor shows one page picker for page + profile (x-streamy: page).
        page: z.string().meta({ 'x-streamy-field': 'page' }).optional(),
        /** The profile of `page`; without it a page of the key's own profile wins. */
        profile: z.string().optional(),
        back: z.boolean().optional(),
        home: z.boolean().optional(),
      })
      .refine((p) => [p.page !== undefined, p.back, p.home].filter(Boolean).length === 1, {
        message: 'Give exactly one of page, back or home',
      })
      .refine((p) => p.profile === undefined || p.page !== undefined, {
        message: 'profile goes with page',
      }),
    face: (p) => ({
      icon: p.back ? 'lucide:arrow-left' : p.home ? 'lucide:house' : 'lucide:layout-grid',
      label: p.back ? 'Back' : p.home ? 'Home' : (p.page ?? 'Page'),
    }),
    run: () => fail('core.nav runs on the device; the daemon lowers it to a local action'),
  });

  ctx.action({
    id: 'brightness',
    title: 'Brightness',
    icon: 'lucide:sun',
    params: BrightnessParams,
    face: (p) => ({
      icon: (p.step ?? 0) < 0 ? 'lucide:sun-dim' : 'lucide:sun',
      label: p.step !== undefined ? `${p.step > 0 ? '+' : ''}${p.step}%` : `${p.level}%`,
    }),
    run: () => fail('core.brightness runs on the device; the daemon lowers it to a local action'),
  });
}

const MEDIA_ICON = {
  playPause: 'lucide:play',
  next: 'lucide:skip-forward',
  prev: 'lucide:skip-back',
} as const;

const MAX_DEPTH = 8;

async function runSteps(
  ctx: PluginContext<CoreSettingsT>,
  steps: readonly ActionStep[],
  inv: Invocation,
  depth: number,
): Promise<ActionResult> {
  if (depth > MAX_DEPTH) return fail('Multi-action nested too deeply');
  for (const step of steps) {
    if (inv.signal.aborted) return fail('Cancelled');
    let res: ActionResult = ok();
    let onError: 'stop' | 'continue' = 'stop';
    if ('delay' in step) {
      if (!(await sleep(step.delay, inv.signal))) return fail('Cancelled');
    } else if ('do' in step) {
      onError = step.onError ?? 'stop';
      if (step.confirm !== undefined && !(await inv.confirm(step.confirm))) return ok();
      const timeout =
        step.timeoutSec !== undefined ? [AbortSignal.timeout(step.timeoutSec * 1000)] : [];
      res = await ctx.invoke(step.do, (step.with ?? {}) as JsonObject, withSignal(inv, timeout));
    } else if ('nav' in step) {
      const nav = step.nav;
      const params: JsonObject =
        nav === 'back'
          ? { back: true }
          : nav === 'home'
            ? { home: true }
            : nav.page !== undefined
              ? { page: nav.page, ...(nav.profile !== undefined ? { profile: nav.profile } : {}) }
              : {};
      res = await ctx.invoke('core.nav', params, inv);
    } else if ('if' in step) {
      let cond: boolean;
      try {
        const c = compile(step.if);
        cond = Boolean(
          c.evaluate((ref) =>
            ref.includes(':') && !ref.startsWith('$')
              ? ctx.vars.get(ref as `${string}:${string}`)
              : undefined,
          ),
        );
      } catch (e) {
        return fail(`if: ${e instanceof Error ? e.message : String(e)}`);
      }
      res = await runSteps(ctx, (cond ? step.then : step.else) ?? [], inv, depth + 1);
    }
    if (!res.ok && onError !== 'continue') return res;
  }
  return ok();
}
