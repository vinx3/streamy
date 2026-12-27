// `streamy flash` / `restore` with a fake process runner and an in-memory filesystem: no esptool,
// no serial port and no board are touched.
import { describe, expect, it } from '@jest/globals';
import {
  FlashError,
  baudLadder,
  candidatePorts,
  choosePort,
  findEsptool,
  parseFlashId,
  parseSecurityInfo,
  runFlash,
  sha256,
} from '../src/flash.js';
import type { FlashDeps, FlashOptions, RunResult, Runner } from '../src/flash.js';

const MiB = 1024 * 1024;
const OK: RunResult = { code: 0, stdout: '', stderr: '' };
const GONE: RunResult = { code: 127, stdout: '', stderr: 'spawn ENOENT', notFound: true };

const FLASH_ID_OK =
  'Chip type:          ESP32-S3 (QFN56) (revision v0.2)\nDetected flash size: 16MB\n';
const SEC_OFF = 'Secure Boot: Disabled\nFlash Encryption: Disabled\n';

interface Call {
  readonly cmd: string;
  readonly args: readonly string[];
}

interface World {
  readonly files: Map<string, Buffer>;
  readonly calls: Call[];
  readonly lines: string[];
  readonly asked: string[];
  deps: FlashDeps;
  /** Called for every esptool invocation; the test decides the outcome. */
  tool: (args: readonly string[], n: number) => RunResult;
  devices: string[];
  daemon: boolean;
  lsofPids: string;
  answer: boolean;
  runsStreamy: boolean;
  esptoolVersion: string | undefined; // output of `esptool version`; undefined = not installed
  boot: { ok: boolean; fw?: string; detail: string };
}

const IMAGE_PATH = '/img/streamy-factory.bin';

function makeImage(): { image: Buffer; manifest: string } {
  const image = Buffer.alloc(0x9000, 0xff);
  image[0] = 0xe9;
  image.fill(0x5a, 0x8000, 0x8c00);
  const manifest = JSON.stringify({
    version: '9.9.9',
    chip: 'esp32s3',
    flashSize: '16MB',
    board: 'guition-esp32-s3-4848s040',
    image: 'streamy-factory.bin',
    bytes: image.length,
    sha256: sha256(image),
  });
  return { image, manifest };
}

function world(): World {
  const files = new Map<string, Buffer>();
  const { image, manifest } = makeImage();
  files.set(IMAGE_PATH, image);
  files.set('/img/manifest.json', Buffer.from(manifest));
  const w: World = {
    files,
    calls: [],
    lines: [],
    asked: [],
    tool: () => OK,
    devices: ['cu.Bluetooth-Incoming-Port', 'cu.usbserial-110'],
    daemon: false,
    runsStreamy: false,
    lsofPids: '',
    answer: true,
    esptoolVersion: 'esptool v5.7.0\n5.7.0\n',
    boot: { ok: true, fw: '9.9.9', detail: 'link up at 115200 baud' },
    deps: undefined as unknown as FlashDeps,
  };
  let n = 0;
  const run: Runner = async (cmd, args) => {
    w.calls.push({ cmd, args });
    if (cmd === 'lsof') return { ...OK, stdout: w.lsofPids };
    const isUvx = cmd === 'uvx';
    const prefixed = isUvx ? args.slice(1) : args;
    if (cmd !== 'esptool' && cmd !== 'esptool.py' && !isUvx) return GONE;
    if (prefixed[0] === 'version') {
      if (w.esptoolVersion === undefined) return GONE;
      return { ...OK, stdout: w.esptoolVersion };
    }
    n += 1;
    return w.tool(prefixed, n);
  };
  w.deps = {
    run,
    listDevices: () => w.devices,
    readFile: (p) => {
      const f = files.get(p);
      if (!f) throw new Error(`no file ${p}`);
      return f;
    },
    writeFile: (p, d) => void files.set(p, d),
    exists: (p) => files.has(p),
    makeTempDir: () => '/tmp/x',
    removeDir: () => undefined,
    confirm: async (q) => {
      w.asked.push(q);
      return w.answer;
    },
    daemonAnswers: async () => w.daemon,
    bootCheck: async () => w.boot,
    sleep: async () => undefined,
    now: () => 0,
    out: (l) => void w.lines.push(l),
  };
  return w;
}

/** The default esptool: chip info and security info are fine, everything else succeeds. */
function healthy(w: World): void {
  w.tool = (args) => {
    const cmd = args[args.indexOf('--baud') + 2] ?? '';
    if (cmd.startsWith('flash')) return { ...OK, stdout: FLASH_ID_OK };
    if (cmd.startsWith('get')) return { ...OK, stdout: SEC_OFF };
    return OK;
  };
}

const base: FlashOptions = { command: 'flash', image: IMAGE_PATH, yes: true, home: '/h' };

/** The esptool subcommand of one recorded call (after the global options). */
const sub = (c: Call): string => {
  const i = c.args.indexOf('--baud');
  return i < 0 ? '' : (c.args[i + 2] ?? '');
};
const subs = (w: World): string[] => w.calls.map(sub).filter((x) => x !== '');
const writes = (w: World): Call[] => w.calls.filter((c) => sub(c).startsWith('write'));

async function refusal(w: World, o: FlashOptions = base): Promise<string> {
  try {
    await runFlash(o, w.deps);
  } catch (e) {
    expect(e).toBeInstanceOf(FlashError);
    return (e as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('esptool discovery', () => {
  it('prefers esptool, then esptool.py, then uvx esptool', async () => {
    const w = world();
    const r1 = await findEsptool(w.deps.run);
    expect(r1.cmd).toBe('esptool');

    const probes = (cmds: string[]): Runner => {
      return async (cmd, args) => {
        w.calls.push({ cmd, args });
        return cmds.includes(cmd) ? { ...OK, stdout: 'esptool.py v4.14.0\n4.14.0\n' } : GONE;
      };
    };
    w.calls.length = 0;
    const r2 = await findEsptool(probes(['esptool.py', 'uvx']));
    expect([r2.cmd, r2.major]).toEqual(['esptool.py', 4]);
    expect(w.calls.map((c) => c.cmd)).toEqual(['esptool', 'esptool.py']);

    w.calls.length = 0;
    const r3 = await findEsptool(probes(['uvx']));
    expect([r3.cmd, r3.prefix, r3.label]).toEqual(['uvx', ['esptool'], 'uvx esptool']);
    expect(w.calls).toEqual([
      { cmd: 'esptool', args: ['version'] },
      { cmd: 'esptool.py', args: ['version'] },
      { cmd: 'uvx', args: ['esptool', 'version'] },
    ]);
  });

  it('says how to install one and exits non-zero when none exists', async () => {
    const w = world();
    w.esptoolVersion = undefined;
    const msg = await refusal(w);
    expect(msg).toContain('brew install esptool');
    expect(msg).toContain('brew install uv');
    expect(writes(w)).toHaveLength(0);
  });

  it('uses underscore spelling for esptool 4 and hyphens for 5', async () => {
    const w4 = world();
    w4.esptoolVersion = 'esptool.py v4.14.0\n4.14.0\n';
    healthy(w4);
    await runFlash(base, w4.deps);
    const wr4 = writes(w4)[0] as Call;
    expect(wr4.args).toContain('write_flash');
    expect(wr4.args).toContain('--flash_mode');
    const w5 = world();
    healthy(w5);
    await runFlash(base, w5.deps);
    expect((writes(w5)[0] as Call).args).toContain('write-flash');
  });
});

describe('port selection', () => {
  it('auto-picks the single usbserial or wchusbserial device', () => {
    expect(choosePort(undefined, ['cu.debug-console', 'cu.usbserial-110'])).toBe(
      '/dev/cu.usbserial-110',
    );
    expect(choosePort(undefined, ['cu.wchusbserial1410'])).toBe('/dev/cu.wchusbserial1410');
  });
  it('lists several candidates and asks for --port', () => {
    const devs = ['cu.usbserial-110', 'cu.wchusbserial1410'];
    expect(candidatePorts(devs)).toHaveLength(2);
    expect(() => choosePort(undefined, devs)).toThrow(/--port/);
    expect(() => choosePort(undefined, devs)).toThrow(/cu\.wchusbserial1410/);
  });
  it('explains an empty port list, and --port wins', () => {
    expect(() => choosePort(undefined, ['cu.Bluetooth-Incoming-Port'])).toThrow(/no board found/);
    expect(choosePort('/dev/cu.x', ['cu.usbserial-1', 'cu.usbserial-2'])).toBe('/dev/cu.x');
  });
  it('passes the chosen port to esptool', async () => {
    const w = world();
    healthy(w);
    await runFlash(base, w.deps);
    const c = w.calls.find((x) => sub(x) === 'flash-id') as Call;
    expect(c.args.slice(c.args.indexOf('--port'), c.args.indexOf('--port') + 2)).toEqual([
      '--port',
      '/dev/cu.usbserial-110',
    ]);
  });
});

describe('pre-flight refusals (nothing is written)', () => {
  it('refuses while a streamy daemon answers', async () => {
    const w = world();
    healthy(w);
    w.daemon = true;
    expect(await refusal(w)).toMatch(/streamy up/);
    expect(subs(w)).toEqual([]);
  });
  it('refuses a busy port and names the process', async () => {
    const w = world();
    healthy(w);
    w.lsofPids = '4242\n';
    expect(await refusal(w)).toContain('4242');
    expect(subs(w)).toEqual([]);
  });
  it('refuses a chip that is not an ESP32-S3', async () => {
    const w = world();
    w.tool = () => ({ ...OK, stdout: 'Chip type: ESP32-C3 (QFN32)\nDetected flash size: 16MB\n' });
    expect(await refusal(w)).toMatch(/ESP32-C3/);
    expect(writes(w)).toHaveLength(0);
  });
  it('refuses a flash that is not 16 MB', async () => {
    const w = world();
    w.tool = () => ({ ...OK, stdout: 'Chip is ESP32-S3 (QFN56)\nDetected flash size: 8MB\n' });
    expect(await refusal(w)).toMatch(/8 MB/);
    expect(writes(w)).toHaveLength(0);
  });
  it('refuses when secure boot is enabled', async () => {
    const w = world();
    w.tool = (args) => {
      const c = args.join(' ');
      if (c.includes('flash-id')) return { ...OK, stdout: FLASH_ID_OK };
      return { ...OK, stdout: 'Secure Boot: Enabled\nFlash Encryption: Disabled\n' };
    };
    expect(await refusal(w)).toMatch(/secure boot is enabled/);
    expect(writes(w)).toHaveLength(0);
  });
  it('refuses when flash encryption is enabled', async () => {
    const w = world();
    w.tool = (args) => {
      if (args.join(' ').includes('flash-id')) return { ...OK, stdout: FLASH_ID_OK };
      return { ...OK, stdout: 'Secure Boot: Disabled\nFlash Encryption: Enabled\n' };
    };
    expect(await refusal(w)).toMatch(/flash encryption is enabled/);
  });
  it('refuses when the security state cannot be read', async () => {
    const w = world();
    w.tool = (args) =>
      args.join(' ').includes('flash-id') ? { ...OK, stdout: FLASH_ID_OK } : { ...OK, stdout: '' };
    expect(await refusal(w)).toMatch(/could not read/);
  });
  it('refuses an image whose sha256 differs from manifest.json', async () => {
    const w = world();
    healthy(w);
    const img = w.files.get(IMAGE_PATH) as Buffer;
    img[0x100] = 0x00;
    const msg = await refusal(w);
    expect(msg).toMatch(/does not match manifest/);
    expect(subs(w)).toEqual([]);
  });
  it('does not write when the user says no', async () => {
    const w = world();
    healthy(w);
    w.answer = false;
    expect(await refusal(w, { ...base, yes: false })).toMatch(/cancelled/);
    expect(w.asked).toHaveLength(1);
    expect(writes(w)).toHaveLength(0);
  });
  it('does not ask with --yes', async () => {
    const w = world();
    healthy(w);
    await runFlash(base, w.deps);
    expect(w.asked).toHaveLength(0);
  });
});

describe('parsers', () => {
  it('reads chip and flash size in the esptool 4 and 5 formats', () => {
    expect(parseFlashId(FLASH_ID_OK)).toEqual({ chip: 'ESP32-S3', flashMB: 16 });
    expect(parseFlashId('Chip is ESP32-S3 (QFN56)\nDetected flash size: 4MB')).toEqual({
      chip: 'ESP32-S3',
      flashMB: 4,
    });
  });
  it('reads the security lines', () => {
    expect(parseSecurityInfo(SEC_OFF)).toEqual({ secureBoot: false, flashEncryption: false });
    expect(parseSecurityInfo('Secure Boot: Enabled\nFlash Encryption: Disabled')).toEqual({
      secureBoot: true,
      flashEncryption: false,
    });
  });
});

describe('writing', () => {
  it('passes the documented argument lists and prints the next step', async () => {
    const w = world();
    healthy(w);
    await runFlash(base, w.deps);
    const common = ['--chip', 'esp32s3', '--port', '/dev/cu.usbserial-110'];
    expect(w.calls.find((c) => sub(c) === 'flash-id')?.args).toEqual([
      ...common,
      '--baud',
      '115200',
      'flash-id',
    ]);
    expect(writes(w)).toHaveLength(1);
    expect((writes(w)[0] as Call).args).toEqual([
      ...common,
      '--baud',
      '460800',
      'write-flash',
      '--flash-mode',
      'dio',
      '--flash-freq',
      '80m',
      '--flash-size',
      '16MB',
      '0x0',
      IMAGE_PATH,
    ]);
    expect(w.lines.join('\n')).toContain('firmware 9.9.9 is running');
    expect(w.lines.at(-1)).toBe('next: pnpm streamy up');
  });

  it('falls back from 460800 to 230400 and then 115200', async () => {
    const w = world();
    healthy(w);
    const healthyTool = w.tool;
    w.tool = (args, n) => {
      if (args.join(' ').includes('write-flash')) {
        const baud = args[args.indexOf('--baud') + 1];
        return baud === '115200' ? OK : { code: 2, stdout: '', stderr: 'A fatal error' };
      }
      return healthyTool(args, n);
    };
    await runFlash(base, w.deps);
    const bauds = writes(w).map((c) => c.args[c.args.indexOf('--baud') + 1]);
    expect(bauds).toEqual(['460800', '230400', '115200']);
  });

  it('gives up after the last speed and says what to do', async () => {
    const w = world();
    healthy(w);
    const healthyTool = w.tool;
    w.tool = (args, n) =>
      args.join(' ').includes('write-flash')
        ? { code: 2, stdout: '', stderr: 'A fatal error' }
        : healthyTool(args, n);
    expect(await refusal(w)).toMatch(/every speed/);
    expect(writes(w)).toHaveLength(3);
  });

  it('only has fallbacks below the chosen speed', () => {
    expect(baudLadder(460800)).toEqual([460800, 230400, 115200]);
    expect(baudLadder(230400)).toEqual([230400, 115200]);
    expect(baudLadder(115200)).toEqual([115200]);
  });

  it('erases first with --erase and says settings are lost', async () => {
    const w = world();
    healthy(w);
    w.answer = true;
    await runFlash({ ...base, yes: false, erase: true }, w.deps);
    expect(subs(w)).toEqual(['flash-id', 'get-security-info', 'erase-flash', 'write-flash']);
    expect(w.asked[0]).toMatch(/settings/);
  });

  it('fails clearly when the board does not boot streamy after the write', async () => {
    const w = world();
    healthy(w);
    w.boot = { ok: false, detail: 'no hello within 25 s' };
    expect(await refusal(w)).toMatch(/no hello within 25 s/);
  });
});

describe('backup', () => {
  /** read-flash writes a 1 MiB filled piece unless the test says this attempt fails. */
  function readingTool(w: World, fails: (offset: number, attempt: number) => boolean): void {
    healthy(w);
    const healthyTool = w.tool;
    const attempts = new Map<number, number>();
    w.tool = (args, n) => {
      const i = args.indexOf('read-flash');
      if (i < 0) return healthyTool(args, n);
      const off = Number(args[i + 1]);
      const out = args[i + 3] as string;
      const a = (attempts.get(off) ?? 0) + 1;
      attempts.set(off, a);
      if (fails(off, a)) return { code: 2, stdout: '', stderr: 'Corrupt data' };
      const piece = Buffer.alloc(MiB, off / MiB);
      if (off === 0 && w.runsStreamy) piece.fill(0x5a, 0x8000, 0x8c00);
      w.files.set(out, piece);
      return OK;
    };
  }

  it('reads 16 chunks of 1 MiB, retries a failing one and prints the sha256', async () => {
    const w = world();
    readingTool(w, (off, attempt) => off === 3 * MiB && attempt === 1);
    await runFlash({ ...base, backup: '/out/stock.bin' }, w.deps);
    const out = w.files.get('/out/stock.bin') as Buffer;
    expect(out.length).toBe(16 * MiB);
    expect(out[3 * MiB]).toBe(3);
    expect(out[15 * MiB + 5]).toBe(15);
    const reads = w.calls.filter((c) => sub(c) === 'read-flash' && c.args.includes('0x100000'));
    expect(reads).toHaveLength(17);
    expect(reads[0]?.args).toContain('0x0');
    const text = w.lines.join('\n');
    expect(text).toContain(sha256(out));
    expect(text).toContain('1 chunk retries');
    expect(text).toContain('chunk 0x300000: retry 1/6');
  });

  it('steps down to a slower speed after two failures and keeps it', async () => {
    const w = world();
    readingTool(w, (_off, attempt) => attempt <= 2 && _off === 0);
    await runFlash({ ...base, backup: '/out/stock.bin' }, w.deps);
    const bauds = w.calls
      .filter((c) => sub(c) === 'read-flash' && c.args.includes('0x100000'))
      .map((c) => c.args[c.args.indexOf('--baud') + 1]);
    expect(bauds.slice(0, 3)).toEqual(['460800', '460800', '230400']);
    expect(new Set(bauds.slice(2))).toEqual(new Set(['230400']));
  });

  it('gives up after 6 retries on one chunk and never writes the file', async () => {
    const w = world();
    readingTool(w, (off) => off === 2 * MiB);
    const msg = await refusal(w, { ...base, backup: '/out/stock.bin' });
    expect(msg).toMatch(/chunk 0x200000 did not read after 6 retries/);
    expect(w.files.has('/out/stock.bin')).toBe(false);
    expect(writes(w)).toHaveLength(0);
  });

  it('reads the backup before writing, and refuses to overwrite an existing file', async () => {
    const w = world();
    readingTool(w, () => false);
    await runFlash({ ...base, backup: '/out/stock.bin' }, w.deps);
    const order = subs(w);
    expect(order.lastIndexOf('read-flash')).toBeLessThan(order.indexOf('write-flash'));
    const w2 = world();
    readingTool(w2, () => false);
    w2.files.set('/out/stock.bin', Buffer.from('mine'));
    expect(await refusal(w2, { ...base, backup: '/out/stock.bin' })).toMatch(
      /refusing to overwrite/,
    );
    expect(writes(w2)).toHaveLength(0);
  });

  it('notes that a board already running streamy only has streamy to back up', async () => {
    const w = world();
    w.runsStreamy = true;
    readingTool(w, () => false);
    await runFlash({ ...base, backup: '/out/stock.bin' }, w.deps);
    expect(w.lines.join('\n')).toMatch(/already runs streamy/);
    const stock = world();
    readingTool(stock, () => false);
    await runFlash({ ...base, backup: '/out/stock.bin' }, stock.deps);
    expect(stock.lines.join('\n')).not.toMatch(/already runs streamy/);
  });
});

describe('restore', () => {
  const restoreOpts: FlashOptions = {
    command: 'restore',
    image: '/b/stock.bin',
    yes: true,
    home: '/h',
  };
  it('writes a 16 MiB backup with the flash settings kept', async () => {
    const w = world();
    healthy(w);
    const b = Buffer.alloc(16 * MiB, 0xff);
    b[0] = 0xe9;
    w.files.set('/b/stock.bin', b);
    await runFlash(restoreOpts, w.deps);
    expect((writes(w)[0] as Call).args.slice(-8)).toEqual([
      '--flash-mode',
      'keep',
      '--flash-freq',
      'keep',
      '--flash-size',
      'keep',
      '0x0',
      '/b/stock.bin',
    ]);
  });
  it('refuses a file that is not a full flash image', async () => {
    const w = world();
    healthy(w);
    w.files.set('/b/stock.bin', Buffer.alloc(MiB, 0xe9));
    expect(await refusal(w, restoreOpts)).toMatch(/exactly 16 MiB/);
    expect(subs(w)).toEqual([]);
  });
  it('shares the same safety checks (daemon running)', async () => {
    const w = world();
    healthy(w);
    w.daemon = true;
    expect(await refusal(w, restoreOpts)).toMatch(/streamy up/);
  });
});
