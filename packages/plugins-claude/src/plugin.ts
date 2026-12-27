import {
  Arc,
  Badge,
  Bar,
  Label,
  Text,
  Tile,
  Value,
  definePlugin,
  type ActionResult,
  type PluginContext,
  type PluginModule,
  type TileElement,
  type Tone,
} from '@streamy/sdk';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { fill, fillColor, kTokens, STATE_BADGE, STATE_INK, usd } from './format.js';
import { defaultHome, type SessionState } from './hook.js';
import { loadSessions, type Session } from './sessions.js';
import { DailySpend, EMPTY_SPEND, type SpendLine, type SpendSummary } from './transcript.js';

export const ClaudeSettings = z.object({
  /** Context size (tokens) from which a session counts as "dumb zone" full. */
  dumbZone: z.number().int().min(1000).default(200_000),
  /** Session keys on the sessions page (the pack declares 8). */
  sessionSlots: z.number().int().min(1).max(24).default(8),
});
export type ClaudeSettingsT = z.infer<typeof ClaudeSettings>;

export interface ClaudePluginOptions {
  /** The streamy home (the daemon passes it); default `~/.config/streamy`. */
  readonly home?: string;
  /** Transcript root; default `~/.claude/projects`. */
  readonly projectsDir?: string;
  readonly now?: () => number;
}

/** Where the status tile's tap goes: the pack `claude`, page `claude-sessions`. */
export const SESSIONS_PAGE = { profile: 'claude', page: 'claude-sessions' } as const;

const SESSIONS_MS = 3000;
const SPEND_MS = 30_000;
const REX_BUNDLE = 'com.superlogical.rex';
const REX_CLI = [
  'rex',
  join(
    homedir(),
    'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current',
    'Rex Server.app/Contents/MacOS/rex',
  ),
];

interface Snap {
  readonly sessions: readonly Session[];
  readonly spend: SpendSummary;
}
const SlotParams = z.object({ slot: z.number().int().min(0).max(23) });
const SpendParams = z.object({ view: z.enum(['total', 'projects', 'models']).default('total') });

const TONE_OF: Readonly<Record<SessionState, Tone>> = {
  waiting: 'rose',
  done: 'mint',
  working: 'azure',
  idle: 'neutral',
};

/** What a slot shows: a session, the "+N more" overflow, or nothing. */
export type SlotView =
  | { readonly kind: 'session'; readonly session: Session }
  | { readonly kind: 'more'; readonly count: number }
  | { readonly kind: 'empty' };

export function slotView(sessions: readonly Session[], slot: number, slots: number): SlotView {
  if (sessions.length > slots && slot === slots - 1) {
    return { kind: 'more', count: sessions.length - (slots - 1) };
  }
  const s = sessions[slot];
  return s && slot < slots ? { kind: 'session', session: s } : { kind: 'empty' };
}

export function createClaudePlugin(options: ClaudePluginOptions = {}): PluginModule {
  return definePlugin({
    id: 'claude',
    name: 'Claude monitor',
    version: '0.1.0',
    engine: '^0.1',
    settings: ClaudeSettings,
    setup(ctx) {
      registerClaude(ctx, options);
    },
  });
}

export const claudePlugin: PluginModule = createClaudePlugin();

function registerClaude(ctx: PluginContext<ClaudeSettingsT>, options: ClaudePluginOptions): void {
  const home = options.home ?? defaultHome();
  const clock = options.now ?? Date.now;
  const daily = new DailySpend({
    now: clock,
    ...(options.projectsDir !== undefined ? { root: options.projectsDir } : {}),
  });
  let snap: Snap = { sessions: [], spend: EMPTY_SPEND };
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const l of [...listeners]) l();
  };

  ctx.vars.define({
    sessions: { title: 'Open Claude Code sessions', type: 'number', initial: 0 },
    attention: { title: 'Sessions waiting for input or done', type: 'number', initial: 0 },
    spendUsd: { title: "Today's API-equivalent spend in USD", type: 'number', initial: 0 },
  });
  const publish = (): void => {
    ctx.vars.set('sessions', snap.sessions.length);
    ctx.vars.set('attention', attention(snap.sessions));
    ctx.vars.set('spendUsd', Math.round(snap.spend.totalUsd * 100) / 100);
    notify();
  };

  const guarded = (what: string, fn: () => Promise<void>): (() => Promise<void>) => {
    let busy = false;
    return async () => {
      if (busy) return;
      busy = true;
      try {
        await fn();
      } catch (e) {
        ctx.log.warn(`claude ${what} failed`, {
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        busy = false;
      }
    };
  };
  const refreshSessions = guarded('sessions', async () => {
    const sessions = await loadSessions({ home, now: clock });
    snap = { ...snap, sessions };
    publish();
  });
  const refreshSpend = guarded('spend', async () => {
    const spend = await daily.refresh();
    snap = { ...snap, spend };
    publish();
  });
  ctx.every(SESSIONS_MS, refreshSessions);
  ctx.every(SPEND_MS, refreshSpend);
  void refreshSessions();
  void refreshSpend();

  const attach = (tile: {
    setState(p: Partial<Snap>): void;
    onDispose(fn: () => void): void;
  }): void => {
    const sync = (): void => tile.setState({ ...snap });
    listeners.add(sync);
    tile.onDispose(() => void listeners.delete(sync));
    sync();
  };
  const initial = (): Snap => ({ ...snap });

  // ---- claude.status: the launcher tile --------------------------------------------------------
  ctx.tile({
    id: 'status',
    title: 'Claude monitor',
    description:
      'Context of the top session, sessions needing you, and today’s spend. Tap opens the sessions page.',
    icon: 'lucide:bot',
    params: z.object({}),
    offline: 'keep',
    initial,
    setup: attach,
    view: ({ state }): TileElement => {
      const top = state.sessions[0];
      const f = top ? fill(top.contextTokens, ctx.settings.get().dumbZone) : 0;
      const n = attention(state.sessions);
      const anyWaiting = state.sessions.some((s) => s.state === 'waiting');
      return Tile({
        plate: n > 0 ? 'tint' : 'slab',
        tone: anyWaiting ? 'rose' : 'orchid',
        active: anyWaiting,
        layout: 'meter',
        children: [
          Arc({ value: f, color: top ? fillColor(f) : 'dim' }),
          Value({ children: usd(state.spend.totalUsd), size: 'md' }),
          Label({ children: 'Claude' }),
          n > 0 ? Badge({ children: String(n), color: anyWaiting ? 'err' : 'ok' }) : false,
        ],
      });
    },
    on: {
      tap: (_tile, inv): Promise<ActionResult> => ctx.invoke('core.nav', { ...SESSIONS_PAGE }, inv),
    },
  });

  // ---- claude.session: one key per open session --------------------------------------------------
  ctx.tile({
    id: 'session',
    title: 'Claude session',
    description: 'One open Claude Code session by attention priority; tap focuses its Rex pane.',
    icon: 'lucide:bot',
    params: SlotParams,
    offline: 'keep',
    initial,
    setup: attach,
    view: ({ state, params, env }): TileElement => {
      const { dumbZone, sessionSlots } = ctx.settings.get();
      const v = slotView(state.sessions, params.slot, sessionSlots);
      if (v.kind === 'empty') return Tile({ plate: 'ghost', tone: 'neutral', disabled: true });
      if (v.kind === 'more') {
        return Tile({
          plate: 'slab',
          tone: 'neutral',
          layout: 'meter',
          children: [Value({ children: `+${v.count}`, size: 'lg' }), Label({ children: 'more' })],
        });
      }
      const s = v.session;
      const f = fill(s.contextTokens, dumbZone);
      return Tile({
        plate: s.state === 'idle' ? 'slab' : 'tint',
        tone: TONE_OF[s.state],
        active: s.state === 'waiting',
        children: [
          Label({ children: s.project, lines: 2 }),
          Badge({ children: STATE_BADGE[s.state], color: STATE_INK[s.state] }),
          Text({
            children: `${kTokens(s.contextTokens)}/${kTokens(dumbZone)}`,
            size: 16,
            weight: 500,
            color: 'dim',
            align: 'center',
            x: 10,
            y: Math.max(0, env.h - 12 - 52),
            w: Math.max(40, env.w - 12 - 20),
          }),
          Bar({ value: f, color: fillColor(f) }),
        ],
      });
    },
    on: {
      tap: (tile) => focusSession(tile.params.slot),
    },
  });

  // ---- claude.spend: today's spend ---------------------------------------------------------------
  ctx.tile({
    id: 'spend',
    title: 'Claude spend',
    description: "Today's API-equivalent spend: total, per project or per model. Use span [3, 1].",
    icon: 'lucide:circle-dollar-sign',
    params: SpendParams,
    offline: 'keep',
    initial,
    setup: attach,
    view: ({ state, params, env }): TileElement => {
      const sp = state.spend;
      if (params.view === 'total') {
        const note =
          sp.unpricedTokens > 0
            ? `${kTokens(sp.tokens)} tok, ${kTokens(sp.unpricedTokens)} unpriced`
            : `${kTokens(sp.tokens)} tokens`;
        return Tile({
          plate: 'slab',
          tone: 'orchid',
          layout: env.span[0] >= 2 ? 'row' : 'value',
          children: [
            Value({ children: usd(sp.totalUsd), size: 'lg', color: 'tone' }),
            Label({ children: 'Spent today', lines: 1 }),
            Text({ children: note, color: 'dim', size: 16 }),
          ],
        });
      }
      const lines = params.view === 'projects' ? sp.byProject : sp.byModel;
      return Tile({
        plate: 'slab',
        tone: 'orchid',
        children: [
          Text({
            children: params.view === 'projects' ? 'Projects today' : 'Models today',
            size: 15,
            color: 'dim',
            x: 10,
            y: 6,
          }),
          ...spendRows(lines, env.w),
        ],
      });
    },
  });

  // ---- claude.focus ------------------------------------------------------------------------------
  const focusSession = async (slot: number): Promise<ActionResult> => {
    const v = slotView(snap.sessions, slot, ctx.settings.get().sessionSlots);
    if (v.kind !== 'session') return { ok: false, error: 'No session' };
    const block = v.session.rexBlock;
    if (block === undefined) return { ok: false, error: 'Session has no Rex pane' };
    for (const bin of REX_CLI) {
      try {
        const r = await ctx.exec([bin, 'focus', block], { timeoutMs: 5000 });
        if (r.code === 0) {
          // best effort: bring the Rex window forward
          await ctx.mac.launch(REX_BUNDLE, { activate: true }).catch(() => undefined);
          return { ok: true };
        }
        if (r.code !== 127) return { ok: false, error: r.stderr.trim() || 'rex focus failed' };
      } catch {
        // rex not at this path; try the next one
      }
    }
    return { ok: false, error: 'rex not found' };
  };

  ctx.action({
    id: 'focus',
    title: 'Focus Claude session',
    description: 'Focus the Rex pane of the session at a slot (`rex focus <block>`).',
    icon: 'lucide:terminal',
    params: SlotParams,
    face: (p) => ({ icon: 'lucide:terminal', label: `Session ${p.slot + 1}` }),
    run: (p) => focusSession(p.slot),
  });
}

const attention = (sessions: readonly Session[]): number =>
  sessions.filter((s) => s.state === 'waiting' || s.state === 'done').length;

/** Up to four "name  $x.xx" rows: the name left, the amount right. */
function spendRows(lines: readonly SpendLine[], width: number): TileElement[] {
  const out: TileElement[] = [];
  const usable = Math.max(120, width - 12 - 20);
  lines.slice(0, 4).forEach((l, i) => {
    const y = 28 + i * 26;
    out.push(
      Text({
        children: l.name.length > 22 ? `${l.name.slice(0, 21)}…` : l.name,
        size: 17,
        x: 10,
        y,
        w: Math.round(usable * 0.62),
      }),
      Text({
        children: usd(l.usd),
        size: 17,
        align: 'right',
        x: 10 + Math.round(usable * 0.62),
        y,
        w: Math.round(usable * 0.38),
      }),
    );
  });
  if (lines.length === 0) {
    out.push(Text({ children: 'Nothing yet', size: 17, color: 'dim', x: 10, y: 28 }));
  }
  return out;
}
