// The `streamy` CLI (spec 4.8), the commands this slice implements.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseConfigText } from '@streamy/config';
import { createMacBridge } from '@streamy/macos';
import type { JsonObject } from '@streamy/types';
import { defaultEditorDir } from './api.js';
import { runClaudeCli } from '@streamy/plugins-claude';
import { startDaemon } from './daemon.js';
import type { Daemon } from './daemon.js';
import { cmdFlash } from './flash.js';
import { EndpointLink, SerialLink } from './link/endpoint-link.js';
import { nodeSerial, pickPort } from './link/serial.js';
import { LogSink } from './log.js';
import type { LogRecord } from './log.js';
import { defaultHome, homePaths, readLinkState } from './paths.js';
import { DeviceSession } from './session.js';
import { STARTER_PLUGIN, developerStarter } from './starter.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = (s: string): void => void process.stdout.write(`${s}\n`);
const errOut = (s: string): void => void process.stderr.write(`${s}\n`);

const USAGE = `streamy <command> [options]

  up [--port P] [--max-baud B] [--api-port N] [--home DIR] [--fake-mac] [--open] [--verbose]
                         run the daemon in the foreground (Ctrl-C stops it); prints the
                         editor URL, --open opens it in the default browser
  init [--force] [--port P] [--home DIR]
                         write a developer starter config to ~/.config/streamy
  status [--json]        link, device, config rev, profile (asks the running daemon)
  press <page> <key> [--gesture tap|long] [--profile ID]
                         inject a key press through the real action path
  verify                 fbCrc-check plate rects of the shown page against the renderer
  fbcrc <x> <y> <w> <h>  device framebuffer CRC of a rect
  bench | stats          device diagnostics
  logs [--device] [-f] [-n N]
                         daemon or device logs
  link-test [--max-baud B] [--seconds S] [--port P]
                         stand-alone link bring-up (daemon must be stopped)
  push-test [--home DIR] start the daemon in-process, push the config, verify, stop
  doctor                 toolchain, port, permissions, link state
  ports                  list serial ports
  flash [--port P] [--image F] [--baud B] [--backup F] [--erase] [--yes]
                         put the release firmware on a board with esptool (no ESP-IDF);
                         stop the daemon first
  restore --image F [--port P] [--baud B] [--yes]
                         write a full 16 MiB backup (from flash --backup) back to the board
  validate [file]        validate a config file
  packs                  list the ready-made packs (asks the running daemon)
  packs add <id> [--no-follow] [--no-shortcut]
                         add a pack's profile to streamy.yaml; --no-follow drops its
                         "show while <app> is frontmost" rule; a profile with no such rule
                         also gets a key that opens it (--no-shortcut skips that)
  claude hooks           print the Claude Code "hooks" settings for the Claude monitor
  claude hook            (called by Claude Code) record a session event from stdin`;

// ------------------------------------------------------------------------------- daemon client

interface ApiInfo {
  readonly url: string;
  readonly token: string;
}

function apiInfo(home: string): ApiInfo {
  const p = homePaths(home);
  if (!existsSync(p.apiFile)) throw new Error('the daemon is not running (start it: streamy up)');
  const { url } = JSON.parse(readFileSync(p.apiFile, 'utf8')) as { url: string };
  const token = readFileSync(p.token, 'utf8').trim();
  return { url, token };
}

async function call(home: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const api = apiInfo(home);
  let res: Response;
  try {
    res = await fetch(`${api.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error(`cannot reach the daemon at ${api.url} (is streamy up running?)`);
  }
  const json = (await res.json()) as unknown;
  if (!res.ok) {
    const e = (json as { error?: string }).error ?? res.statusText;
    throw new Error(`daemon: ${e}`);
  }
  return json;
}

// ------------------------------------------------------------------------------- commands

async function cmdUp(home: string, v: Record<string, unknown>): Promise<void> {
  const d = await startDaemon({
    home,
    device: typeof v['port'] === 'string' ? v['port'] : 'auto',
    apiPort: v['api-port'] ? Number(v['api-port']) : 47800,
    openEditor: false,
    fakeMac: v['fake-mac'] === true,
    ...(v['max-baud'] ? { maxBaud: Number(v['max-baud']) } : {}),
    consoleLevel: v['verbose'] === true ? 'debug' : 'info',
  });
  out(`editor: ${d.apiUrl}/`);
  if (!existsSync(join(defaultEditorDir(), 'index.html'))) {
    errOut('the editor is not built yet: pnpm --filter @streamy/editor build');
  }
  if (v['open'] === true) {
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    execFile(opener, [`${d.apiUrl}/`], (e) => {
      if (e) errOut(`could not open the browser: ${e.message}`);
    });
  }
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    errOut('stopping...');
    void d.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function cmdInit(home: string, v: Record<string, unknown>): Promise<void> {
  const p = homePaths(home);
  if (existsSync(p.config) && v['force'] !== true) {
    out(`${p.config} exists; keeping it (use --force to overwrite)`);
    return;
  }
  mkdirSync(home, { recursive: true });
  const sink = new LogSink({ console: false });
  const mac = await createMacBridge({ log: sink.logger('macos') });
  const installed = await mac.installedApps().catch(() => []);
  const text = developerStarter({
    installed,
    port: typeof v['port'] === 'string' ? v['port'] : 'auto',
  });
  const parsed = parseConfigText(text);
  if (!parsed.config) {
    throw new Error(`starter config is invalid: ${JSON.stringify(parsed.errors)}`);
  }
  writeFileSync(p.config, text);
  mkdirSync(join(home, 'plugins'), { recursive: true });
  const hello = join(home, 'plugins', 'hello.tsx');
  if (!existsSync(hello)) writeFileSync(hello, STARTER_PLUGIN);
  writeFileSync(
    join(home, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          jsx: 'react-jsx',
          jsxImportSource: '@streamy/sdk',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          target: 'ES2023',
          noEmit: true,
        },
        include: ['plugins'],
      },
      null,
      2,
    )}\n`,
  );
  const gi = join(home, '.gitignore');
  if (!existsSync(gi)) writeFileSync(gi, '.streamy/\nnode_modules/\n');
  const sdk = resolve(here, '../../sdk');
  const link = join(home, 'node_modules', '@streamy', 'sdk');
  if (!existsSync(link)) {
    mkdirSync(dirname(link), { recursive: true });
    try {
      symlinkSync(sdk, link, 'dir');
    } catch {
      // an IDE convenience only
    }
  }
  out(`wrote ${p.config}`);
  out(`apps: ${installed.length} installed found; deck uses the ones present`);
}

async function cmdStatus(home: string, v: Record<string, unknown>): Promise<void> {
  const s = (await call(home, 'GET', '/api/v1/status')) as Record<string, unknown>;
  if (v['json'] === true) {
    out(JSON.stringify(s, null, 2));
    return;
  }
  const dev = s['device'] as Record<string, unknown>;
  const link = s['link'] as Record<string, unknown>;
  const deck = s['deck'] as Record<string, unknown>;
  out(`streamyd ${String(s['version'])}  config rev ${String(s['rev'])}`);
  out(
    `device   ${dev['connected'] ? 'connected' : 'not connected'}  fw ${String(dev['fw'])}  ` +
      `boot ${String(dev['bootId'])}  ${String(dev['baud'])} baud  mode ${String(dev['mode'])}  ` +
      `bri ${String(dev['brightness'])}`,
  );
  out(
    `link     rx ${String(link['rxFrames'])} frames  crc errors ${String(link['crcErrors'])}  ` +
      `retx ${String(link['retransmits'])}  rto ${String(link['rtoCount'])}`,
  );
  out(`profile  ${String(deck['profile'])}  page ${String(deck['page'])}`);
  out(
    `pushes   ${String(deck['pushes'])} page.put, ${String(deck['patches'])} page.patch, ` +
      `${String(s['assetBytesSent'])} asset bytes`,
  );
  const errs = s['configErrors'] as { path: string; message: string; line: number }[];
  for (const e of errs) out(`config   ERROR line ${e.line} ${e.path}: ${e.message}`);
}

async function cmdPress(home: string, pos: string[], v: Record<string, unknown>): Promise<void> {
  const [page, key] = pos;
  if (!page || !key) throw new Error('usage: streamy press <page> <key> [--gesture long]');
  const r = (await call(home, 'POST', '/api/v1/device/press', {
    page,
    key,
    gesture: typeof v['gesture'] === 'string' ? v['gesture'] : 'tap',
    ...(typeof v['profile'] === 'string' ? { profile: v['profile'] } : {}),
  })) as { result: { ok: boolean; error?: string; toast?: string } | null };
  if (r.result === null) out('no action bound to that gesture');
  else if (r.result.ok) out(`ok${r.result.toast ? `: ${r.result.toast}` : ''}`);
  else {
    out(`failed: ${r.result.error ?? ''}`);
    process.exitCode = 1;
  }
}

async function cmdVerify(home: string): Promise<void> {
  const r = (await call(home, 'POST', '/api/v1/device/command', { op: 'verify' })) as {
    page: number;
    checked: number;
    matched: number;
    skipped: number;
    rects: { key: string; r: number[]; want: number; got: number; match: boolean }[];
  };
  for (const x of r.rects) {
    out(
      `${x.match ? 'MATCH   ' : 'MISMATCH'} key ${x.key.padEnd(10)} r=[${x.r.join(',')}] ` +
        `want=${x.want.toString(16)} got=${x.got.toString(16)}`,
    );
  }
  out(`page ${r.page}: ${r.matched}/${r.checked} plate rects match (${r.skipped} keys skipped)`);
  if (r.matched !== r.checked || r.checked === 0) process.exitCode = 2;
}

function printLog(r: LogRecord): void {
  const extra = r.data && Object.keys(r.data).length > 0 ? ` ${JSON.stringify(r.data)}` : '';
  out(`${r.at} ${r.level.padEnd(5)} ${r.tag}: ${r.msg}${extra}`);
}

async function cmdLogs(home: string, v: Record<string, unknown>): Promise<void> {
  const p = homePaths(home);
  const file = v['device'] === true ? p.deviceLog : p.daemonLog;
  const n = Number(v['n'] ?? 50);
  if (!existsSync(file)) {
    out(`no log yet at ${file}`);
    if (v['f'] !== true) return;
  }
  const dump = (text: string): void => {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        printLog(JSON.parse(line) as LogRecord);
      } catch {
        out(line);
      }
    }
  };
  let size = 0;
  if (existsSync(file)) {
    const text = readFileSync(file, 'utf8');
    size = Buffer.byteLength(text);
    dump(
      text
        .split('\n')
        .slice(-n - 1)
        .join('\n'),
    );
  }
  if (v['f'] !== true) return;
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    if (!existsSync(file)) continue;
    const st = statSync(file);
    if (st.size < size) size = 0;
    if (st.size > size) {
      const buf = readFileSync(file);
      dump(buf.subarray(size).toString('utf8'));
      size = st.size;
    }
  }
}

async function cmdLinkTest(home: string, v: Record<string, unknown>): Promise<void> {
  const seconds = Number(v['seconds'] ?? 10);
  const maxBaud = Number(v['max-baud'] ?? v['baud'] ?? 500000);
  const sink = new LogSink({ consoleLevel: 'info' });
  const log = sink.logger('link-test');
  const deps = await nodeSerial();
  let upAt = 0;
  const session = new DeviceSession(
    sink.logger('session'),
    {
      ready: (info) => {
        upAt = Date.now();
        log.info('hello ok', { fw: info.fw, bootId: info.bootId.toString(16), rot: info.rot });
      },
      lost: (r) => log.warn('lost', { reason: r }),
      event: (m) => log.info('event', { t: m.t }),
      text: (l) => log.info(`device text: ${l}`),
      deviceLog: (_lv, tag, text) => log.debug(`${tag}: ${text}`),
      badBaud: (b) => log.warn('bad baud', { baud: b }),
      port: (open, path, error) => log.info('port', { open, path: path ?? '', error: error ?? '' }),
    },
    'streamy-link-test/0.1.0',
  );
  const link = new SerialLink(
    {
      port: typeof v['port'] === 'string' ? v['port'] : 'auto',
      maxBaud,
      window: 1,
      badBauds: readLinkState(homePaths(home)).badBauds ?? [],
    },
    deps,
    session.handlers(),
  );
  session.attach(link);
  link.start();
  const t0 = Date.now();
  while (!session.ready) {
    if (Date.now() - t0 > 20_000) throw new Error('no link within 20 s');
    await new Promise((r) => setTimeout(r, 20));
  }
  log.info('link up', { baud: session.baud, ms: upAt - t0 });
  const rtts: number[] = [];
  const end = Date.now() + seconds * 1000;
  let n = 0;
  while (Date.now() < end) {
    const a = Date.now();
    await session.request('sys.stats', {}, { timeoutMs: 2000 });
    rtts.push(Date.now() - a);
    n += 1;
  }
  rtts.sort((a, b) => a - b);
  const st = link.stats();
  out(
    `link-test: ${n} sys.stats round trips in ${seconds} s at ${session.baud} baud, rtt p50 ` +
      `${rtts[Math.floor(rtts.length / 2)] ?? 0} ms max ${rtts[rtts.length - 1] ?? 0} ms; ` +
      `rxFrames ${st.rxFrames} crcErrors ${st.crcErrors} retransmits ${st.retransmits} ` +
      `rto ${st.rtoCount} noise ${st.noiseBytes} B`,
  );
  session.notify('sys.host', { e: 5 });
  await new Promise((r) => setTimeout(r, 50));
  await link.close();
  session.dispose();
}

async function cmdPushTest(home: string, v: Record<string, unknown>): Promise<void> {
  const d: Daemon = await startDaemon({
    home,
    device: typeof v['port'] === 'string' ? v['port'] : 'auto',
    apiPort: 0,
    openEditor: false,
    fakeMac: false,
    watchConfig: false,
  });
  try {
    const t0 = Date.now();
    while (!d.deck.lastSync) {
      if (Date.now() - t0 > 60_000) throw new Error('device not in sync within 60 s');
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 700));
    const r = await d.deck.verify();
    for (const x of r.rects) {
      out(`${x.match ? 'MATCH   ' : 'MISMATCH'} key ${x.key.padEnd(10)} r=[${x.r.join(',')}]`);
    }
    out(`push-test: ${r.matched}/${r.checked} plate rects match, ${r.skipped} skipped`);
    if (r.matched !== r.checked || r.checked === 0) process.exitCode = 2;
  } finally {
    await d.stop();
  }
}

async function cmdDoctor(home: string): Promise<void> {
  const tool = (cmd: string, args: string[]): string => {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .trim()
        .split('\n')[0] as string;
    } catch {
      return 'not found';
    }
  };
  out(`node     ${process.version}`);
  out(`pnpm     ${tool('pnpm', ['-v'])}`);
  const idf = join(process.env['HOME'] ?? '', 'esp/esp-idf');
  out(`esp-idf  ${existsSync(idf) ? idf : 'not found (~/esp/esp-idf)'}`);
  const { list } = await nodeSerial();
  const ports = await list();
  const port = pickPort('auto', ports);
  out(`port     ${port ?? 'no CH340 (VID 1a86) found'}`);
  const p = homePaths(home);
  out(`home     ${home} (${existsSync(p.config) ? 'config present' : 'no config: streamy init'})`);
  const ls = readLinkState(p);
  out(`link     lastBaud ${ls.lastBaud ?? '-'} badBauds [${(ls.badBauds ?? []).join(', ')}]`);
  const sink = new LogSink({ console: false });
  const mac = await createMacBridge({ log: sink.logger('macos') });
  const perm = await mac.permissions().catch(() => undefined);
  out(
    perm
      ? `tcc      accessibility ${perm.accessibility}, automation ${perm.automation} ` +
          `(grant to: ${perm.grantee})`
      : 'tcc      probe failed',
  );
  try {
    const s = (await call(home, 'GET', '/api/v1/status')) as JsonObject;
    out(`daemon   running, link ${JSON.stringify(s['link'])}`);
  } catch (e) {
    out(`daemon   ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function cmdPorts(): Promise<void> {
  const { list } = await nodeSerial();
  for (const p of await list()) {
    out(`${p.path}${p.vendorId ? `  vid ${p.vendorId} pid ${p.productId ?? '?'}` : ''}`);
  }
}

interface PackRow {
  id: string;
  name: string;
  category: string;
  source: string;
  installable: boolean;
  reason?: string;
  installedAs?: string;
  grid: [number, number] | null;
  keyCount: number;
  error?: string;
  follows?: { name: string }[];
}

async function cmdPacks(home: string, pos: string[], v: Record<string, unknown>): Promise<void> {
  const [sub, id] = pos;
  if (sub === undefined || sub === 'list') {
    const rows = (await call(home, 'GET', '/api/v1/packs')) as PackRow[];
    if (v['json'] === true) {
      out(JSON.stringify(rows, null, 2));
      return;
    }
    const w = Math.max(4, ...rows.map((r) => r.id.length));
    for (const r of rows) {
      const grid = r.grid ? `${r.grid[0]}x${r.grid[1]}` : '-';
      const follows = r.follows?.length ? `follows ${r.follows.map((f) => f.name).join(', ')}` : '';
      const state = r.error
        ? `ERROR ${r.error}`
        : r.installedAs
          ? `added as ${r.installedAs}`
          : r.installable
            ? 'available'
            : `not installable: ${r.reason ?? ''}`;
      out(
        `${r.id.padEnd(w)}  ${r.name.padEnd(16)} ${r.category.padEnd(13)} ${grid.padEnd(4)} ` +
          `${String(r.keyCount).padStart(2)} keys  ${r.source.padEnd(7)}  ${state}` +
          (follows ? `  (${follows})` : ''),
      );
    }
    return;
  }
  if (sub === 'add') {
    if (!id) throw new Error('usage: streamy packs add <id> [--no-follow] [--no-shortcut]');
    const cfg = (await call(home, 'GET', '/api/v1/config')) as { rev: number };
    const followApp = v['no-follow'] !== true && v['follow'] !== false;
    const api = apiInfo(home);
    const res = await fetch(`${api.url}/api/v1/packs/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      headers: { authorization: `Bearer ${api.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        baseRev: cfg.rev,
        followApp,
        ...(v['no-shortcut'] === true ? { addShortcut: false } : {}),
      }),
    });
    const body = (await res.json()) as {
      rev?: number;
      profile?: string;
      shortcut?: { profile: string; page: string; key: string; at: [number, number] } | null;
      shortcutNote?: string;
      error?: string;
      errors?: { path: string; message: string }[];
    };
    if (res.status === 200) {
      out(`added profile "${body.profile ?? ''}" (config rev ${String(body.rev)})`);
      const sc = body.shortcut;
      if (sc) {
        out(
          `added key "${sc.key}" that opens it on ${sc.profile}/${sc.page} ` +
            `at column ${sc.at[0] + 1}, row ${sc.at[1] + 1}`,
        );
      } else if (body.shortcutNote) {
        out(`no key added: ${body.shortcutNote}`);
      }
      return;
    }
    if (res.status === 409) throw new Error('the config changed while adding; run it again');
    const why = body.error ?? body.errors?.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(`cannot add pack "${id}": ${why ?? res.statusText}`);
  }
  throw new Error(`unknown packs command "${sub}" (packs | packs add <id> [--no-follow])`);
}

function cmdValidate(home: string, file: string | undefined): void {
  const f = file ?? homePaths(home).config;
  const parsed = parseConfigText(readFileSync(f, 'utf8'));
  if (parsed.config) {
    out(`${f}: ok`);
    return;
  }
  for (const e of parsed.errors) errOut(`${f}:${e.line ?? 0}: ${e.path}: ${e.message}`);
  process.exitCode = 1;
}

export async function main(argv: readonly string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  const { values: v, positionals } = parseArgs({
    args: [...rest],
    allowPositionals: true,
    strict: false,
    options: {
      home: { type: 'string' },
      port: { type: 'string' },
      'max-baud': { type: 'string' },
      baud: { type: 'string' },
      'api-port': { type: 'string' },
      'fake-mac': { type: 'boolean' },
      'no-open': { type: 'boolean' },
      'no-follow': { type: 'boolean' },
      'no-shortcut': { type: 'boolean' },
      open: { type: 'boolean' },
      verbose: { type: 'boolean' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
      device: { type: 'boolean' },
      f: { type: 'boolean', short: 'f' },
      n: { type: 'string', short: 'n' },
      gesture: { type: 'string' },
      profile: { type: 'string' },
      seconds: { type: 'string' },
      image: { type: 'string' },
      backup: { type: 'string' },
      erase: { type: 'boolean' },
      yes: { type: 'boolean' },
    },
  });
  const home = typeof v['home'] === 'string' ? resolve(v['home']) : defaultHome();
  switch (cmd) {
    case 'up':
      return cmdUp(home, v);
    case 'init':
      return cmdInit(home, v);
    case 'status':
      return cmdStatus(home, v);
    case 'press':
      return cmdPress(home, positionals, v);
    case 'verify':
      return cmdVerify(home);
    case 'fbcrc': {
      const r = positionals.map(Number);
      if (r.length !== 4 || r.some((x) => !Number.isFinite(x))) throw new Error('fbcrc x y w h');
      out(JSON.stringify(await call(home, 'POST', '/api/v1/device/command', { op: 'fbCrc', r })));
      return;
    }
    case 'bench':
    case 'stats':
      out(JSON.stringify(await call(home, 'POST', '/api/v1/device/command', { op: cmd })));
      return;
    case 'logs':
      return cmdLogs(home, v);
    case 'link-test':
      return cmdLinkTest(home, v);
    case 'push-test':
      return cmdPushTest(home, v);
    case 'doctor':
      return cmdDoctor(home);
    case 'ports':
      return cmdPorts();
    case 'flash':
    case 'restore':
      return cmdFlash(cmd, home, v);
    case 'validate':
      return cmdValidate(home, positionals[0]);
    case 'packs':
      return cmdPacks(home, positionals, v);
    case 'claude':
      process.exitCode = runClaudeCli(positionals, { home });
      return;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      out(USAGE);
      return;
    default:
      errOut(`unknown command ${cmd}\n\n${USAGE}`);
      process.exitCode = 1;
  }
}

export { EndpointLink };
