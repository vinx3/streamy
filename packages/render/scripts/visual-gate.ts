// Visual gate (M2): a 3 x 3 developer-productivity page compiled by @streamy/scene, rendered by
// @streamy/render and composited like the device. Writes docs/img/gate-3x3.png.
// Run: pnpm --filter @streamy/render gate
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { V1_CAPS } from '../../protocol/src/index.js';
import { bindAssets, compilePage, gridGeometry, hexOf } from '../../scene/src/index.js';
import type { KeyModel, PageModel } from '../../scene/src/index.js';
import { OBSIDIAN_THEME, Renderer, measureText, previewPage } from '../src/index.js';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../../../docs/img/gate-3x3.png');

const APPS: Readonly<Record<string, string>> = {
  'com.microsoft.VSCode': '/Applications/Visual Studio Code.app',
  'com.mitchellh.ghostty': '/Applications/Ghostty.app',
  'com.github.GitHubClient': '/Applications/GitHub Desktop.app',
};

const iconDir = mkdtempSync(join(tmpdir(), 'streamy-gate-icons-'));

/** Extract an app's icns with plutil + sips and return a 256 px PNG. Never committed. */
async function appIcon(bundleId: string, px: number): Promise<Uint8Array> {
  const app = APPS[bundleId];
  if (!app) throw new Error(`no app for ${bundleId}`);
  const { stdout } = await run('plutil', [
    '-extract',
    'CFBundleIconFile',
    'raw',
    join(app, 'Contents/Info.plist'),
  ]);
  let name = stdout.trim();
  if (!name.endsWith('.icns')) name += '.icns';
  const dst = join(iconDir, `${bundleId}-${px}.png`);
  await run('sips', [
    '-s',
    'format',
    'png',
    '-Z',
    String(px),
    join(app, 'Contents/Resources', name),
    '--out',
    dst,
  ]);
  return new Uint8Array(readFileSync(dst));
}

const key = (
  id: string,
  r: number,
  c: number,
  tile: KeyModel['tile'],
  extra: Partial<KeyModel> = {},
): KeyModel => ({ id, at: [c, r], span: [1, 1], face: {}, ...(tile ? { tile } : {}), ...extra });

const el = (
  type: string,
  props: Record<string, string | number | boolean | number[]> = {},
  children: KeyModel['tile'][] = [],
) => ({
  type,
  props,
  children: children.filter((c): c is NonNullable<typeof c> => c !== undefined),
});

const page: PageModel = {
  id: 1,
  title: 'Dev',
  cols: 3,
  rows: 3,
  strip: true,
  keys: [
    key(
      'code',
      0,
      0,
      el('Tile', { tone: 'azure', plate: 'slab', active: true }, [
        el('Icon', { src: 'app:com.microsoft.VSCode' }),
        el('Label', { children: 'VS Code' }),
      ]),
    ),
    key(
      'term',
      0,
      1,
      el('Tile', { tone: 'mint', plate: 'slab' }, [
        el('Icon', { src: 'app:com.mitchellh.ghostty' }),
        el('Label', { children: 'Ghostty' }),
      ]),
    ),
    key(
      'gh',
      0,
      2,
      el('Tile', { tone: 'neutral', plate: 'slab' }, [
        el('Icon', { src: 'app:com.github.GitHubClient' }),
        el('Label', { children: 'GitHub Desktop' }),
      ]),
    ),
    key(
      'pomo',
      1,
      0,
      el('Tile', { tone: 'amber', plate: 'tint', layout: 'meter', active: true }, [
        el('Arc', { value: 0.42, color: 'tone' }),
        el('Countdown', { timer: 0, format: 'm:ss', size: 'md', remMs: 872000 }),
        el('Label', { children: 'Focus' }),
      ]),
    ),
    key(
      'cpu',
      1,
      1,
      el('Tile', { tone: 'azure', plate: 'slab', layout: 'value' }, [
        el('Label', { children: 'CPU' }),
        el('Value', { children: '37%', size: 'lg', color: 'ink' }),
        el('Spark', {
          values: [
            0.2, 0.25, 0.22, 0.4, 0.35, 0.5, 0.3, 0.28, 0.45, 0.6, 0.38, 0.37, 0.42, 0.33, 0.37,
          ],
          fill: true,
          color: 'tone',
        }),
      ]),
    ),
    key(
      'clock',
      1,
      2,
      el('Tile', { tone: 'neutral', plate: 'slab', layout: 'hero' }, [
        el('Label', { children: 'Sat 28 Nov' }),
        el('Clock', { format: '%H:%M', size: 'lg' }),
      ]),
    ),
    key(
      'test',
      2,
      0,
      el('Tile', { tone: 'mint', plate: 'solid' }, [
        el('Icon', { src: 'lucide:play' }),
        el('Label', { children: 'Run tests' }),
      ]),
    ),
    key(
      'deploy',
      2,
      1,
      el('Tile', { tone: 'rose', plate: 'tint' }, [
        el('Icon', { src: 'lucide:rocket' }),
        el('Label', { children: 'Deploy to production' }),
      ]),
    ),
    key(
      'review',
      2,
      2,
      el('Tile', { tone: 'azure', plate: 'tint' }, [
        el('Icon', { src: 'lucide:git-pull-request' }),
        el('Label', { children: 'Review' }),
      ]),
    ),
  ],
};

async function main(): Promise<void> {
  const renderer = new Renderer({
    cacheDir: join(tmpdir(), 'streamy-gate-cache'),
    theme: OBSIDIAN_THEME,
    appIcon,
  });
  const grid = gridGeometry(3, 3, true);
  const compiled = compilePage({
    page,
    theme: OBSIDIAN_THEME,
    caps: V1_CAPS,
    grid,
    measure: measureText,
  });
  for (const w of compiled.warnings) console.warn('warning:', w);
  const real = new Map<string, Uint8Array>();
  let bytes = 0;
  for (const ref of compiled.refs) {
    const blob = await renderer.request(ref.req);
    real.set(hexOf(ref.id), blob.id);
    bytes += blob.bytes.length;
  }
  const dev = bindAssets(compiled.page, real);
  const png = previewPage(dev, {
    theme: OBSIDIAN_THEME,
    assets: (id) => renderer.blob(id),
    now: new Date(Date.UTC(2026, 10, 28, 10, 9, 0)),
    timers: { 0: { remMs: 872000, durMs: 1500000 } },
    pageCount: 3,
    pageIndex: 0,
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, png);
  console.log(
    `wrote ${out}: ${compiled.refs.length} assets, ${bytes} blob bytes, rev ${dev.rev.toString(16)}`,
  );
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
