// Start and stop a throwaway streamy daemon for the E2E run and for screenshots.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, '../../..');

export interface DaemonInfo {
  readonly url: string;
  readonly token: string;
  readonly home: string;
  readonly pid: number;
}

export function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => ok(port));
    });
  });
}

export async function startDaemon(): Promise<{ info: DaemonInfo; child: ChildProcess }> {
  const home = mkdtempSync(join(tmpdir(), 'streamy-editor-e2e-'));
  const port = await freePort();
  if (port === 47800) throw new Error('refusing to use the real daemon port');
  const child = spawn(
    process.execPath,
    [
      join(REPO, 'packages/core/bin/streamy.mjs'),
      'up',
      '--home',
      home,
      '--fake-mac',
      '--api-port',
      String(port),
      // A device path that does not exist: no serial port is ever opened.
      '--port',
      '/dev/streamy-e2e-none',
    ],
    { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], detached: false },
  );
  let out = '';
  child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (out += d.toString()));
  const url = `http://127.0.0.1:${port}`;
  const tokenFile = join(home, '.streamy', 'token');
  const end = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`daemon exited early:\n${out}`);
    if (existsSync(tokenFile)) {
      const token = readFileSync(tokenFile, 'utf8').trim();
      try {
        const r = await fetch(`${url}/api/v1/status`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (r.ok) return { info: { url, token, home, pid: child.pid ?? 0 }, child };
      } catch {
        // not listening yet
      }
    }
    if (Date.now() > end) {
      child.kill('SIGTERM');
      throw new Error(`daemon did not come up:\n${out}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
