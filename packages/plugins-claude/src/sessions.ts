// Open Claude Code sessions: the state files the hook writes, enriched with transcript context.
import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { claudePaths, type SessionFile, type SessionState } from './hook.js';
import { readContext, type SessionContext } from './transcript.js';

export const STALE_MS = 12 * 3_600_000;

export interface Session {
  readonly sessionId: string;
  readonly project: string;
  readonly cwd: string;
  readonly state: SessionState;
  readonly message: string | undefined;
  readonly rexBlock: string | undefined;
  readonly updatedAt: number;
  /** Context tokens of the last main-thread message; 0 when the transcript is unreadable. */
  readonly contextTokens: number;
  readonly model: string | undefined;
}

const PRIORITY: Readonly<Record<SessionState, number>> = {
  waiting: 0,
  done: 1,
  working: 2,
  idle: 3,
};

/** Attention order: waiting, done, working, idle; most recent first within a state. */
export function sortSessions<T extends { state: SessionState; updatedAt: number }>(
  list: readonly T[],
): T[] {
  return [...list].sort(
    (a, b) => PRIORITY[a.state] - PRIORITY[b.state] || b.updatedAt - a.updatedAt,
  );
}

const STATES: ReadonlySet<string> = new Set(['idle', 'working', 'waiting', 'done']);

function parseFile(text: string): SessionFile | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o['sessionId'] !== 'string' || typeof o['updatedAt'] !== 'number') return undefined;
  if (typeof o['state'] !== 'string' || !STATES.has(o['state'])) return undefined;
  return {
    sessionId: o['sessionId'],
    cwd: typeof o['cwd'] === 'string' ? o['cwd'] : '',
    transcriptPath: typeof o['transcriptPath'] === 'string' ? o['transcriptPath'] : '',
    ...(typeof o['rexBlock'] === 'string' && o['rexBlock'] !== ''
      ? { rexBlock: o['rexBlock'] }
      : {}),
    state: o['state'] as SessionState,
    ...(typeof o['message'] === 'string' ? { message: o['message'] } : {}),
    updatedAt: o['updatedAt'],
  };
}

export interface LoadOptions {
  readonly home: string;
  readonly now?: () => number;
  /** Override for tests. */
  readonly context?: (transcriptPath: string) => Promise<SessionContext | undefined>;
}

export async function loadSessions(opts: LoadOptions): Promise<Session[]> {
  const now = (opts.now ?? Date.now)();
  const dir = claudePaths(opts.home).sessions;
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const ctxOf = opts.context ?? readContext;
  const out: Session[] = [];
  for (const name of names) {
    let file: SessionFile | undefined;
    try {
      file = parseFile(await readFile(join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!file || now - file.updatedAt > STALE_MS) continue;
    const ctx = file.transcriptPath ? await ctxOf(file.transcriptPath) : undefined;
    out.push({
      sessionId: file.sessionId,
      project: basename(file.cwd) || file.cwd || 'session',
      cwd: file.cwd,
      state: file.state,
      message: file.message,
      rexBlock: file.rexBlock,
      updatedAt: file.updatedAt,
      contextTokens: ctx?.tokens ?? 0,
      model: ctx?.model,
    });
  }
  return sortSessions(out);
}
