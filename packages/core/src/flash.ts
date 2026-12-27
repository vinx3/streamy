// `streamy flash` and `streamy restore`: put the release firmware (or a full backup) on a board
// with esptool, without ESP-IDF. Everything that touches the outside world (spawning, the
// filesystem, prompts, the daemon, the boot check) goes through `FlashDeps` so Jest can fake it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SerialLink } from './link/endpoint-link.js';
import { nodeSerial } from './link/serial.js';
import { LogSink } from './log.js';
import { homePaths } from './paths.js';
import { DeviceSession } from './session.js';

const here = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_IMAGE = resolve(here, '../../../firmware/release/streamy-factory.bin');
const FLASH_BYTES = 16 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const CHUNK_RETRIES = 6;
const PT_OFFSET = 0x8000;
const PT_BYTES = 0xc00;
const BAUD_FALLBACKS = [230400, 115200];

// ------------------------------------------------------------------------------- dependencies

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The command does not exist (spawn ENOENT). */
  readonly notFound?: boolean;
}

export interface RunOptions {
  /** Show the child's output live (progress bars of long writes). */
  readonly echo?: boolean;
}

export type Runner = (
  cmd: string,
  args: readonly string[],
  opts?: RunOptions,
) => Promise<RunResult>;

export interface BootResult {
  readonly ok: boolean;
  readonly fw?: string;
  readonly detail: string;
}

export interface FlashDeps {
  readonly run: Runner;
  /** Names in /dev (for example `cu.usbserial-110`). */
  readonly listDevices: () => string[];
  readonly readFile: (path: string) => Buffer;
  readonly writeFile: (path: string, data: Buffer) => void;
  readonly exists: (path: string) => boolean;
  readonly makeTempDir: () => string;
  readonly removeDir: (path: string) => void;
  readonly confirm: (question: string) => Promise<boolean>;
  /** True when a streamy daemon answers on its API port. */
  readonly daemonAnswers: (home: string) => Promise<boolean>;
  /** Reset-free link check after flashing: waits for the firmware's hello. */
  readonly bootCheck: (port: string) => Promise<BootResult>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly out: (line: string) => void;
}

export interface FlashOptions {
  readonly command: 'flash' | 'restore';
  readonly port?: string;
  readonly image?: string;
  readonly baud?: number;
  readonly backup?: string;
  readonly erase?: boolean;
  readonly yes?: boolean;
  readonly home: string;
}

/** A user-facing failure: the message is printed as is and the exit code is non-zero. */
export class FlashError extends Error {}

// ------------------------------------------------------------------------------- esptool

export interface EsptoolTool {
  readonly cmd: string;
  readonly prefix: readonly string[];
  readonly label: string;
  readonly major: number;
}

const INSTALL_HELP = [
  'esptool was not found. Install one of these and run the command again:',
  '  brew install esptool    (puts `esptool` on PATH)',
  '  brew install uv         (streamy then runs `uvx esptool`)',
].join('\n');

/** `esptool`, then `esptool.py`, then `uvx esptool`: the first that answers `version`. */
export async function findEsptool(run: Runner): Promise<EsptoolTool> {
  const candidates: { cmd: string; prefix: string[]; label: string }[] = [
    { cmd: 'esptool', prefix: [], label: 'esptool' },
    { cmd: 'esptool.py', prefix: [], label: 'esptool.py' },
    { cmd: 'uvx', prefix: ['esptool'], label: 'uvx esptool' },
  ];
  for (const c of candidates) {
    const r = await run(c.cmd, [...c.prefix, 'version']);
    if (r.notFound || r.code !== 0) continue;
    const m = /(\d+)\.\d+/.exec(r.stdout + r.stderr);
    if (!m) continue;
    return { ...c, major: Number(m[1]) };
  }
  throw new FlashError(INSTALL_HELP);
}

/** esptool 5 spells commands and options with hyphens, 4.x with underscores. */
export function spell(tool: EsptoolTool, name: string): string {
  const dashes = /^-*/.exec(name)?.[0] ?? '';
  const word = name.slice(dashes.length);
  return dashes + (tool.major >= 5 ? word.replaceAll('_', '-') : word.replaceAll('-', '_'));
}

class Esptool {
  constructor(
    private readonly tool: EsptoolTool,
    private readonly run: Runner,
    readonly port: string,
  ) {}

  args(baud: number, command: string, rest: readonly string[]): string[] {
    const s = (n: string): string => spell(this.tool, n);
    return [
      ...this.tool.prefix,
      '--chip',
      'esp32s3',
      '--port',
      this.port,
      '--baud',
      String(baud),
      s(command),
      ...rest.map((a) => (a.startsWith('--') ? s(a) : a)),
    ];
  }

  exec(baud: number, command: string, rest: readonly string[], echo = false): Promise<RunResult> {
    return this.run(this.tool.cmd, this.args(baud, command, rest), { echo });
  }
}

// ------------------------------------------------------------------------------- pure helpers

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface Manifest {
  readonly version: string;
  readonly chip: string;
  readonly flashSize: string;
  readonly board: string;
  readonly image: string;
  readonly bytes: number;
  readonly sha256: string;
}

export function parseManifest(text: string): Manifest {
  const m = JSON.parse(text) as Partial<Manifest>;
  if (
    typeof m.version !== 'string' ||
    typeof m.sha256 !== 'string' ||
    typeof m.bytes !== 'number' ||
    typeof m.image !== 'string'
  ) {
    throw new FlashError('manifest.json is not a streamy release manifest');
  }
  return m as Manifest;
}

export function candidatePorts(devices: readonly string[]): string[] {
  return devices
    .filter((d) => /^cu\.(usbserial-|wchusbserial)/.test(d))
    .sort()
    .map((d) => `/dev/${d}`);
}

export function choosePort(want: string | undefined, devices: readonly string[]): string {
  if (want) return want;
  const found = candidatePorts(devices);
  if (found.length === 1) return found[0] as string;
  if (found.length === 0) {
    throw new FlashError(
      'no board found (no /dev/cu.usbserial-* or /dev/cu.wchusbserial* device).\n' +
        'Plug it in with a data cable, check `ls /dev/cu.*`, or pass --port <path>.',
    );
  }
  throw new FlashError(
    `several serial devices found, pass --port <path>:\n${found.map((p) => `  ${p}`).join('\n')}`,
  );
}

export interface ChipFacts {
  readonly chip: string | undefined;
  readonly flashMB: number | undefined;
}

export function parseFlashId(text: string): ChipFacts {
  const chip = /Chip (?:type\s*:|is)\s*(ESP32[A-Za-z0-9-]*)/i.exec(text)?.[1]?.toUpperCase();
  const mb = /Detected flash size:\s*(\d+)\s*MB/i.exec(text)?.[1];
  return { chip, flashMB: mb === undefined ? undefined : Number(mb) };
}

export interface SecurityFacts {
  readonly secureBoot: boolean | undefined;
  readonly flashEncryption: boolean | undefined;
}

export function parseSecurityInfo(text: string): SecurityFacts {
  const flag = (re: RegExp): boolean | undefined => {
    const m = re.exec(text);
    if (!m) return undefined;
    return /^(enabled|true|yes|1)/i.test(m[1] ?? '');
  };
  // Both esptool 4 and 5 print these two lines; anything else is treated as unreadable.
  const secureBoot = flag(/Secure Boot\s*:\s*(\w+)/i);
  const flashEncryption = flag(/Flash Encryption\s*:\s*(\w+)/i);
  return { secureBoot, flashEncryption };
}

// ------------------------------------------------------------------------------- the flow

interface Ctx {
  readonly o: FlashOptions;
  readonly d: FlashDeps;
  readonly esp: Esptool;
  readonly baud: number;
}

const ok = (c: Ctx, text: string): void => c.d.out(`  [ok]   ${text}`);
const warn = (c: Ctx, text: string): void => c.d.out(`  [note] ${text}`);

async function mustRun(
  c: Ctx,
  baud: number,
  command: string,
  rest: readonly string[],
  what: string,
): Promise<RunResult> {
  const r = await c.esp.exec(baud, command, rest);
  if (r.code !== 0) {
    const tail = (r.stderr || r.stdout).trim().split('\n').slice(-6).join('\n');
    throw new FlashError(`${what} failed (esptool exit ${r.code}):\n${tail}`);
  }
  return r;
}

async function preflightChip(c: Ctx): Promise<void> {
  const r = await mustRun(c, 115200, 'flash-id', [], 'reading chip and flash info');
  const f = parseFlashId(r.stdout + r.stderr);
  if (f.chip === undefined) throw new FlashError('could not tell which chip is on the port');
  if (f.chip !== 'ESP32-S3') {
    throw new FlashError(`wrong board: the chip is ${f.chip}, streamy needs an ESP32-S3.`);
  }
  if (f.flashMB !== 16) {
    throw new FlashError(
      `wrong board: ${f.flashMB === undefined ? 'unknown' : `${f.flashMB} MB`} flash, ` +
        'streamy needs 16 MB (Guition ESP32-S3 4848S040).',
    );
  }
  ok(c, 'chip ESP32-S3, 16 MB flash');
  const s = await mustRun(c, 115200, 'get-security-info', [], 'reading security info');
  const sec = parseSecurityInfo(s.stdout + s.stderr);
  if (sec.secureBoot === true) {
    throw new FlashError('secure boot is enabled on this chip: refusing to flash.');
  }
  if (sec.flashEncryption === true) {
    throw new FlashError('flash encryption is enabled on this chip: refusing to flash.');
  }
  if (sec.secureBoot === undefined || sec.flashEncryption === undefined) {
    throw new FlashError('could not read the secure boot / flash encryption state: not flashing.');
  }
  ok(c, 'secure boot and flash encryption are off');
}

interface LoadedImage {
  readonly path: string;
  readonly data: Buffer;
  readonly manifest?: Manifest;
}

function loadFlashImage(c: Ctx): LoadedImage {
  const path = resolve(c.o.image ?? DEFAULT_IMAGE);
  if (!c.d.exists(path)) {
    throw new FlashError(
      `image not found: ${path}\nThe repo ships firmware/release/streamy-factory.bin; ` +
        'git checkout or pnpm fw:release recreates it.',
    );
  }
  const data = c.d.readFile(path);
  if (data.length > FLASH_BYTES) throw new FlashError('image is larger than the 16 MB flash');
  const mpath = join(dirname(path), 'manifest.json');
  if (!c.d.exists(mpath)) {
    if (c.o.image === undefined) throw new FlashError(`manifest.json missing next to ${path}`);
    warn(c, `no manifest.json next to ${path}: image hash not checked`);
    return { path, data };
  }
  const manifest = parseManifest(c.d.readFile(mpath).toString('utf8'));
  const got = sha256(data);
  if (manifest.image !== path.split('/').pop() && c.o.image !== undefined) {
    warn(c, `manifest.json describes ${manifest.image}, not this file: image hash not checked`);
    return { path, data };
  }
  if (got !== manifest.sha256 || data.length !== manifest.bytes) {
    throw new FlashError(
      `image does not match manifest.json (corrupt or edited):\n` +
        `  manifest ${manifest.sha256} (${manifest.bytes} bytes)\n` +
        `  image    ${got} (${data.length} bytes)`,
    );
  }
  if (manifest.chip !== 'esp32s3' || manifest.flashSize !== '16MB') {
    throw new FlashError(`manifest.json is for ${manifest.chip} / ${manifest.flashSize}`);
  }
  ok(c, `image ${manifest.image} firmware ${manifest.version}, sha256 verified`);
  return { path, data, manifest };
}

async function guardPort(c: Ctx): Promise<void> {
  if (await c.d.daemonAnswers(c.o.home)) {
    throw new FlashError(
      'a streamy daemon is running and holds the port: stop `streamy up` (Ctrl-C) first.',
    );
  }
  const lsof = await c.d.run('lsof', ['-t', c.esp.port]);
  const pids = lsof.notFound ? '' : lsof.stdout.trim().split('\n').filter(Boolean).join(', ');
  if (pids) {
    throw new FlashError(
      `${c.esp.port} is in use by process ${pids}: close it (a serial monitor, streamy up) first.`,
    );
  }
  ok(c, `port ${c.esp.port} is free`);
}

export interface BackupResult {
  readonly sha256: string;
  readonly retries: number;
  readonly ms: number;
  readonly data: Buffer;
}

/** Whole-flash read in 1 MiB pieces, each retried up to 6 times (long CH340 reads are flaky). */
export async function backupFlash(c: Ctx, file: string): Promise<BackupResult> {
  if (c.d.exists(file)) throw new FlashError(`${file} exists: refusing to overwrite a backup`);
  const t0 = c.d.now();
  const tmp = c.d.makeTempDir();
  const parts: Buffer[] = [];
  let retries = 0;
  // Reads fail in bursts on this CH340 link, mostly at the higher speeds: after two failures in
  // a row at one speed the backup steps down a rung and stays there for the later chunks.
  const ladder = baudLadder(c.baud);
  let rung = 0;
  let misses = 0;
  let lastError = '';
  try {
    for (let off = 0; off < FLASH_BYTES; off += CHUNK) {
      const piece = join(tmp, `chunk-${off.toString(16)}.bin`);
      const label = `0x${off.toString(16)}`;
      let got: Buffer | undefined;
      for (let attempt = 0; attempt <= CHUNK_RETRIES && !got; attempt += 1) {
        if (attempt > 0) {
          retries += 1;
          c.d.out(`  chunk ${label}: retry ${attempt}/${CHUNK_RETRIES} at ${ladder[rung]} baud`);
        }
        const r = await c.esp.exec(ladder[rung] as number, 'read-flash', [
          `0x${off.toString(16)}`,
          `0x${CHUNK.toString(16)}`,
          piece,
        ]);
        if (r.code === 0 && c.d.exists(piece)) {
          const b = c.d.readFile(piece);
          if (b.length === CHUNK) got = b;
        }
        if (got) {
          misses = 0;
        } else {
          lastError = (r.stderr || r.stdout).trim().split('\n').slice(-1).join('');
          misses += 1;
          if (misses >= 2 && rung < ladder.length - 1) {
            rung += 1;
            misses = 0;
          }
        }
      }
      if (!got) {
        throw new FlashError(
          `backup failed: chunk ${label} did not read after ${CHUNK_RETRIES} retries ` +
            `(${lastError}).\nTry another USB cable or port. The board was not changed.`,
        );
      }
      parts.push(got);
      c.d.out(`  read ${((off + CHUNK) / CHUNK).toString().padStart(2)}/16 MiB`);
    }
  } finally {
    c.d.removeDir(tmp);
  }
  const all = Buffer.concat(parts);
  c.d.writeFile(file, all);
  return { sha256: sha256(all), retries, ms: c.d.now() - t0, data: all };
}

/** True when the flash read back carries our partition table (the board already ran streamy). */
function runsStreamy(flash: Buffer, image: LoadedImage | undefined): boolean {
  if (!image || image.data.length < PT_OFFSET + PT_BYTES) return false;
  return flash
    .subarray(PT_OFFSET, PT_OFFSET + PT_BYTES)
    .equals(image.data.subarray(PT_OFFSET, PT_OFFSET + PT_BYTES));
}

/** Baud first, then the slower fallbacks (230400, 115200) that are below it. */
export function baudLadder(baud: number): number[] {
  return [baud, ...BAUD_FALLBACKS.filter((b) => b < baud)];
}

async function writeImage(c: Ctx, path: string, keep: boolean): Promise<void> {
  const settings = keep
    ? ['--flash-mode', 'keep', '--flash-freq', 'keep', '--flash-size', 'keep']
    : ['--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', '16MB'];
  let last: RunResult | undefined;
  for (const baud of baudLadder(c.baud)) {
    c.d.out(`writing at ${baud} baud (esptool verifies the written data by hash) ...`);
    last = await c.esp.exec(baud, 'write-flash', [...settings, '0x0', path], true);
    if (last.code === 0) return;
    c.d.out(`write failed at ${baud} baud (exit ${last.code})`);
  }
  const tail = ((last?.stderr ?? '') || (last?.stdout ?? '')).trim().split('\n').slice(-6);
  throw new FlashError(
    `writing the image failed at every speed.\n${tail.join('\n')}\n` +
      'The board may not boot now. Run the command again (it is safe to repeat), and if it keeps ' +
      'failing try another cable or port. To go back to stock: streamy restore --image <backup>.',
  );
}

async function ask(c: Ctx, question: string): Promise<void> {
  if (c.o.yes === true) return;
  if (!(await c.d.confirm(question))) throw new FlashError('cancelled, nothing was changed.');
}

export async function runFlash(o: FlashOptions, d: FlashDeps): Promise<void> {
  const tool = await findEsptool(d.run);
  const port = choosePort(o.port, d.listDevices());
  const baud = o.baud ?? 460800;
  const c: Ctx = { o, d, esp: new Esptool(tool, d.run, port), baud };
  const isFlash = o.command === 'flash';

  d.out(
    `${isFlash ? 'streamy flash' : 'streamy restore'}  (${tool.label} ${tool.major}.x, ${port})`,
  );
  d.out('pre-flight:');
  ok(c, `${tool.label} found`);
  await guardPort(c);

  let image: LoadedImage | undefined;
  let restorePath: string | undefined;
  if (isFlash) {
    image = loadFlashImage(c);
  } else {
    if (!o.image) throw new FlashError('usage: streamy restore --image <backup.bin> [--port P]');
    restorePath = resolve(o.image);
    if (!d.exists(restorePath)) throw new FlashError(`backup not found: ${restorePath}`);
    const data = d.readFile(restorePath);
    if (data.length !== FLASH_BYTES) {
      throw new FlashError(
        `${restorePath} is ${data.length} bytes, a full backup is exactly 16 MiB (${FLASH_BYTES}).`,
      );
    }
    if (data[0] !== 0xe9)
      throw new FlashError('this is not a flash backup (no bootloader at 0x0).');
    ok(c, `backup ${restorePath}, 16 MiB, sha256 ${sha256(data).slice(0, 16)}...`);
  }
  await preflightChip(c);

  if (isFlash && o.backup) {
    d.out(`backing up the whole flash to ${o.backup} (1 MiB chunks, ${CHUNK_RETRIES} retries) ...`);
    const b = await backupFlash(c, resolve(o.backup));
    ok(c, `backup written: ${o.backup}`);
    if (runsStreamy(b.data, image)) {
      warn(c, 'this board already runs streamy: the backup only contains streamy, not stock.');
    }
    d.out(`         sha256 ${b.sha256}`);
    d.out(`         ${(b.ms / 1000).toFixed(1)} s, ${b.retries} chunk retries`);
  }

  const what = isFlash
    ? `This overwrites the board's firmware with streamy ${image?.manifest?.version ?? ''}` +
      `${o.erase ? ' after erasing the whole flash (settings and stored data are lost)' : ''}.`
    : 'This overwrites the whole flash of the board with the backup (streamy is removed).';
  await ask(c, `${what} Continue?`);

  if (o.erase) {
    d.out('erasing the flash ...');
    await mustRun(c, baud, 'erase-flash', [], 'erasing the flash');
  }
  await writeImage(c, (image?.path ?? restorePath) as string, !isFlash);
  ok(c, 'image written and verified');

  if (!isFlash) {
    d.out('restored. Unplug and replug the board; it should start the way the backup did.');
    return;
  }
  d.out('waiting for streamy to boot ...');
  await d.sleep(1500);
  const boot = await d.bootCheck(port);
  if (!boot.ok) {
    throw new FlashError(
      `the image is written but streamy did not answer: ${boot.detail}\n` +
        'Unplug and replug the board and run `pnpm streamy doctor`. A dark screen right after a ' +
        'flash usually means the board needs a power cycle.',
    );
  }
  ok(c, `streamy firmware ${boot.fw ?? '?'} is running (${boot.detail})`);
  d.out('');
  d.out('next: pnpm streamy up');
}

// ------------------------------------------------------------------------------- real deps

const realRunner: Runner = (cmd, args, opts) =>
  new Promise((resolveRun) => {
    const child = spawn(cmd, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => {
      stdout += b.toString('utf8');
      if (opts?.echo) process.stdout.write(b);
    });
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString('utf8');
      if (opts?.echo) process.stderr.write(b);
    });
    child.on('error', (e: NodeJS.ErrnoException) =>
      resolveRun({ code: 127, stdout, stderr: e.message, notFound: e.code === 'ENOENT' }),
    );
    child.on('close', (code) => resolveRun({ code: code ?? 1, stdout, stderr }));
  });

async function realDaemonAnswers(home: string): Promise<boolean> {
  const p = homePaths(home);
  if (!existsSync(p.apiFile)) return false;
  try {
    const { url } = JSON.parse(readFileSync(p.apiFile, 'utf8')) as { url: string };
    await fetch(`${url}/api/v1/status`, { signal: AbortSignal.timeout(1500) });
    return true; // any HTTP answer, even 401, means a daemon is alive
  } catch {
    return false;
  }
}

async function realBootCheck(port: string): Promise<BootResult> {
  const sink = new LogSink({ console: false });
  const deps = await nodeSerial();
  let fw: string | undefined;
  let baud = 0;
  const session = new DeviceSession(
    sink.logger('flash'),
    {
      ready: (info) => {
        fw = info.fw;
      },
      lost: () => undefined,
      event: () => undefined,
      text: () => undefined,
      deviceLog: () => undefined,
      badBaud: () => undefined,
      port: () => undefined,
    },
    'streamy-flash/0.1.0',
  );
  const link = new SerialLink(
    { port, maxBaud: 115200, window: 1, badBauds: [] },
    deps,
    session.handlers(),
  );
  session.attach(link);
  link.start();
  const t0 = Date.now();
  try {
    while (!session.ready) {
      if (Date.now() - t0 > 25_000) return { ok: false, detail: 'no hello within 25 s' };
      await new Promise((r) => setTimeout(r, 50));
    }
    baud = session.baud;
    return { ok: true, ...(fw !== undefined ? { fw } : {}), detail: `link up at ${baud} baud` };
  } finally {
    await link.close();
    session.dispose();
  }
}

async function realConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) {
    throw new FlashError('not an interactive terminal: pass --yes to confirm.');
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((r) => rl.question(`${question} [y/N] `, r));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

export function realFlashDeps(): FlashDeps {
  return {
    run: realRunner,
    listDevices: () => {
      try {
        return readdirSync('/dev');
      } catch {
        return [];
      }
    },
    readFile: (p) => readFileSync(p),
    writeFile: (p, data) => writeFileSync(p, data),
    exists: (p) => existsSync(p),
    makeTempDir: () => mkdtempSync(join(tmpdir(), 'streamy-flash-')),
    removeDir: (p) => rmSync(p, { recursive: true, force: true }),
    confirm: realConfirm,
    daemonAnswers: realDaemonAnswers,
    bootCheck: realBootCheck,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    out: (line) => void process.stdout.write(`${line}\n`),
  };
}

/** The CLI entry: `v` is the parsed option bag of cli.ts. */
export async function cmdFlash(
  command: 'flash' | 'restore',
  home: string,
  v: Record<string, unknown>,
): Promise<void> {
  if (v['help'] === true) {
    process.stdout.write(
      'streamy flash [--port P] [--image F] [--baud 460800] [--backup F] [--erase] [--yes]\n' +
        'streamy restore --image <backup.bin> [--port P] [--baud B] [--yes]\n',
    );
    return;
  }
  const str = (k: string): string | undefined => (typeof v[k] === 'string' ? v[k] : undefined);
  const baud = str('baud') !== undefined ? Number(str('baud')) : undefined;
  if (baud !== undefined && (!Number.isInteger(baud) || baud < 9600)) {
    throw new FlashError(`bad --baud ${str('baud')}`);
  }
  const port = str('port');
  const image = str('image');
  const backup = str('backup');
  try {
    await runFlash(
      {
        command,
        home,
        ...(port !== undefined ? { port } : {}),
        ...(image !== undefined ? { image } : {}),
        ...(baud !== undefined ? { baud } : {}),
        ...(backup !== undefined ? { backup } : {}),
        erase: v['erase'] === true,
        yes: v['yes'] === true,
      },
      realFlashDeps(),
    );
  } catch (e) {
    if (e instanceof FlashError) {
      process.stderr.write(`${e.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw e;
  }
}
