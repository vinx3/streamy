// Process entry for the CLI (run through bin/streamy.mjs with the tsx loader).
const argv = process.argv.slice(2);

if (argv[0] === 'claude') {
  // Claude Code runs `claude hook` on every tool call: skip loading the daemon.
  const { runClaudeCli } = await import('@streamy/plugins-claude');
  const { defaultHome } = await import('./paths.js');
  const i = argv.indexOf('--home');
  const home = i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : defaultHome();
  const code = runClaudeCli(
    argv.slice(1).filter((a, j, all) => a !== '--home' && all[j - 1] !== '--home'),
    { home },
  );
  process.exit(code);
}

const { main } = await import('./cli.js');
const longRunning = argv[0] === 'up' || (argv[0] === 'logs' && argv.includes('-f'));
main(argv)
  .then(() => {
    if (!longRunning) process.exit(process.exitCode ?? 0);
  })
  .catch((e: unknown) => {
    process.stderr.write(`streamy: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
