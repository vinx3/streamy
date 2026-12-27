import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@jest/globals';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');
const header = join(
  pkg,
  '..',
  '..',
  'firmware',
  'components',
  'sy_proto',
  'include',
  'sy_proto_gen.h',
);

function snapshot(): string {
  const files = readdirSync(join(pkg, 'src', 'gen'))
    .sort()
    .map((f) => join(pkg, 'src', 'gen', f));
  const h = createHash('sha256');
  for (const f of [...files, header]) h.update(readFileSync(f));
  return h.digest('hex');
}

describe('pnpm gen', () => {
  it('is idempotent and writes the documented names', () => {
    const run = (): void => {
      execFileSync(join(pkg, '..', '..', 'node_modules', '.bin', 'tsx'), ['scripts/gen.ts'], {
        cwd: pkg,
        stdio: 'pipe',
      });
    };
    run();
    const first = snapshot();
    run();
    expect(snapshot()).toBe(first);
    const text = readFileSync(header, 'utf8');
    expect(text).toMatch(/#define SY_K_P\s+1\n/);
    expect(text).toMatch(/#define SY_T_PAGE_PUT\s+0x21\n/);
    expect(text).toMatch(/#define SY_T_EV_KEY\s+0x80\n/);
    expect(text).toMatch(/#define SY_FT_HELLO_ACK\s+6\n/);
  }, 60000);
});
