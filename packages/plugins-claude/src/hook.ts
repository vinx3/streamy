// The Claude Code hook side: `streamy claude hook` turns hook events into one small state file
// per session under `<home>/claude/sessions/`, which the plugin polls.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type SessionState = 'idle' | 'working' | 'waiting' | 'done';

/** The state file written for each open Claude Code session. */
export interface SessionFile {
  readonly sessionId: string;
  readonly cwd: string;
  readonly transcriptPath: string;
  readonly rexBlock?: string;
  readonly state: SessionState;
  readonly message?: string;
  readonly updatedAt: number;
}

export interface ClaudePaths {
  readonly dir: string;
  readonly sessions: string;
  readonly log: string;
}

/** The streamy home (same rule as the daemon: `$STREAMY_HOME` or `~/.config/streamy`). */
export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  const e = env['STREAMY_HOME'];
  return e && e.length > 0 ? resolve(e) : join(homedir(), '.config', 'streamy');
}

export function claudePaths(home: string): ClaudePaths {
  const dir = join(home, 'claude');
  return { dir, sessions: join(dir, 'sessions'), log: join(dir, 'hook.log') };
}

const STATE_OF: Readonly<Record<string, SessionState>> = {
  SessionStart: 'idle',
  UserPromptSubmit: 'working',
  PreToolUse: 'working',
  PostToolUse: 'working',
  Notification: 'waiting',
  Stop: 'done',
};

/** Hook events streamy listens to. */
export const HOOK_EVENTS: readonly string[] = [...Object.keys(STATE_OF), 'SessionEnd'];

/** The session id is a file name: keep it to safe characters. */
export const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_');

export interface HookOptions {
  readonly home: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

export type HookResult = 'written' | 'deleted' | 'ignored';

const strOf = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

/** Apply one hook event (the parsed stdin JSON). Throws on filesystem errors. */
export function applyHook(input: unknown, opts: HookOptions): HookResult {
  if (typeof input !== 'object' || input === null) return 'ignored';
  const o = input as Record<string, unknown>;
  const sessionId = strOf(o['session_id']);
  const event = strOf(o['hook_event_name']);
  if (sessionId === undefined || event === undefined) return 'ignored';
  const paths = claudePaths(opts.home);
  const file = join(paths.sessions, `${safeId(sessionId)}.json`);
  if (event === 'SessionEnd') {
    rmSync(file, { force: true });
    return 'deleted';
  }
  const state = STATE_OF[event];
  if (state === undefined) return 'ignored';
  let prev: Partial<SessionFile> = {};
  try {
    prev = JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionFile>;
  } catch {
    // first event of the session
  }
  const rexBlock = strOf((opts.env ?? process.env)['REX_BLOCK']) ?? prev.rexBlock;
  const message = event === 'Notification' ? strOf(o['message']) : undefined;
  const next: SessionFile = {
    sessionId,
    cwd: strOf(o['cwd']) ?? prev.cwd ?? '',
    transcriptPath: strOf(o['transcript_path']) ?? prev.transcriptPath ?? '',
    ...(rexBlock !== undefined ? { rexBlock } : {}),
    state,
    ...(message !== undefined ? { message } : {}),
    updatedAt: (opts.now ?? Date.now)(),
  };
  mkdirSync(paths.sessions, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
  return 'written';
}

/** Never throws: a hook must not break Claude Code. Errors go to `<home>/claude/hook.log`. */
export function runHook(stdin: string, opts: HookOptions): HookResult {
  try {
    return applyHook(JSON.parse(stdin) as unknown, opts);
  } catch (e) {
    try {
      const paths = claudePaths(opts.home);
      mkdirSync(paths.dir, { recursive: true });
      const when = new Date((opts.now ?? Date.now)()).toISOString();
      appendFileSync(paths.log, `${when} ${e instanceof Error ? e.message : String(e)}\n`);
    } catch {
      // nothing left to try
    }
    return 'ignored';
  }
}

/** The `hooks` object to paste into `~/.claude/settings.json`. */
export function hooksSnippet(command: string): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = {};
  for (const ev of HOOK_EVENTS) {
    const tool = ev === 'PreToolUse' || ev === 'PostToolUse';
    hooks[ev] = [
      { ...(tool ? { matcher: '*' } : {}), hooks: [{ type: 'command', command, timeout: 5 }] },
    ];
  }
  return { hooks };
}
