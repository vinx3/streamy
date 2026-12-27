import { execFileSync } from 'node:child_process';
import { REPO, startDaemon } from './daemon.js';

export default async function globalSetup(): Promise<() => Promise<void>> {
  // The daemon serves apps/editor/dist, so the run always tests a fresh build.
  execFileSync('pnpm', ['--filter', '@streamy/editor', 'build'], { cwd: REPO, stdio: 'ignore' });
  const { info, child } = await startDaemon();
  // Environment set here reaches the test workers.
  process.env['STREAMY_E2E'] = JSON.stringify(info);
  return async () => {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (child.exitCode === null) child.kill('SIGKILL');
  };
}
