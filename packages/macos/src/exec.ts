import { spawn } from 'node:child_process';
import { homedir } from 'node:os';

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Written to the child's stdin, then stdin is closed. */
  input?: string;
}
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
/** Anything that can run a program: the real one below, or a fake in tests. */
export type Runner = (
  file: string,
  args: readonly string[],
  opts?: ExecOptions,
) => Promise<ExecResult>;

const MAX_OUTPUT = 1024 * 1024;

export function expandHome(p: string, home: string = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return `${home}${p.slice(1)}`;
  return p;
}

/** Spawn a program without a shell; never throws, errors become `code: 127` or `-1`. */
export const spawnRunner: Runner = (file, args, opts = {}) =>
  new Promise<ExecResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const done = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut });
    };
    let child;
    try {
      child = spawn(file, [...args], {
        cwd: opts.cwd === undefined ? undefined : expandHome(opts.cwd),
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      stderr = e instanceof Error ? e.message : String(e);
      resolve({ code: 127, stdout, stderr, timedOut });
      return;
    }
    const kill = (): void => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    };
    const onAbort = (): void => kill();
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, opts.timeoutMs)
      : undefined;
    if (opts.signal) {
      if (opts.signal.aborted) kill();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString('utf8');
    });
    child.on('error', (e: Error) => {
      stderr += e.message;
      done(127);
    });
    child.on('close', (code) => done(code ?? -1));
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });

/** `ctx.exec` semantics: a string runs through `zsh -lc`, an array is spawned without a shell. */
export function execCommand(
  cmd: string | readonly string[],
  opts: ExecOptions = {},
  runner: Runner = spawnRunner,
): Promise<ExecResult> {
  if (typeof cmd === 'string') return runner('/bin/zsh', ['-lc', cmd], opts);
  const [file, ...rest] = cmd;
  if (file === undefined) {
    return Promise.resolve({ code: 127, stdout: '', stderr: 'empty command', timedOut: false });
  }
  return runner(file, rest, opts);
}
