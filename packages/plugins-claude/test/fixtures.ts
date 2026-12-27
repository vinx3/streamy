import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const tmp = (): string => mkdtempSync(join(tmpdir(), 'claude-test-'));

export interface LineOpts {
  readonly id?: string;
  readonly req?: string;
  readonly ts: Date;
  readonly model?: string;
  readonly cwd?: string;
  readonly sidechain?: boolean;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export function line(o: LineOpts): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: o.ts.toISOString(),
    cwd: o.cwd ?? '/work/alpha',
    sessionId: 's1',
    isSidechain: o.sidechain ?? false,
    ...(o.req !== undefined ? { requestId: o.req } : {}),
    message: {
      id: o.id,
      model: o.model ?? 'claude-opus-5',
      role: 'assistant',
      usage: {
        input_tokens: o.input ?? 0,
        output_tokens: o.output ?? 0,
        cache_read_input_tokens: o.cacheRead ?? 0,
        cache_creation_input_tokens: o.cacheWrite ?? 0,
      },
    },
  });
}

export function write(file: string, lines: readonly string[], trailingNewline = true): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.join('\n') + (trailingNewline ? '\n' : ''));
}
