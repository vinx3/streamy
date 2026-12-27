// `streamy claude hook | hooks`, kept free of the daemon so a hook starts quickly.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultHome, hooksSnippet, runHook } from './hook.js';

export interface ClaudeCliIO {
  readonly home?: string;
  readonly readStdin?: () => string;
  readonly out?: (s: string) => void;
}

/** Absolute path of the dependency-free hook script (plain node, no tsx, no PATH lookup). */
export const HOOK_SCRIPT: string = fileURLToPath(
  new URL('../bin/claude-hook.mjs', import.meta.url),
);

/** The hook command: absolute node + absolute script, both double-quoted. */
export const hookCommand = (): string => `"${process.execPath}" "${HOOK_SCRIPT}"`;

export const CLAUDE_USAGE = `streamy claude <command>

  hook    read a Claude Code hook event on stdin and record the session state (never fails)
  hooks   print the "hooks" settings to paste into ~/.claude/settings.json`;

/** Returns the exit code. `hook` always returns 0. */
export function runClaudeCli(args: readonly string[], io: ClaudeCliIO = {}): number {
  const out = io.out ?? ((s: string): void => void process.stdout.write(`${s}\n`));
  const sub = args[0];
  if (sub === 'hook') {
    try {
      const raw = (io.readStdin ?? ((): string => readFileSync(0, 'utf8')))();
      runHook(raw, { home: io.home ?? defaultHome() });
    } catch {
      // empty or closed stdin: nothing to record
    }
    return 0;
  }
  if (sub === 'hooks') {
    out(JSON.stringify(hooksSnippet(hookCommand()), null, 2));
    return 0;
  }
  process.stderr.write(`${CLAUDE_USAGE}\n`);
  return 1;
}
