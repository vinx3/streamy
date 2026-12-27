#!/usr/bin/env node
// `streamy` launcher: the workspace runs its TypeScript sources directly, so start Node with the
// tsx loader (an absolute URL, so it resolves from any working directory). Worker threads inherit
// the loader through execArgv.
import { spawn } from 'node:child_process';
import process from 'node:process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tsx = pathToFileURL(require.resolve('tsx')).href;
const main = join(here, '..', 'src', 'main.ts');
const child = spawn(
  process.execPath,
  ['--import', tsx, '--disable-warning=ExperimentalWarning', main, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    // forward (a terminal Ctrl-C reaches both; the child ignores the duplicate)
    child.kill(sig);
  });
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
