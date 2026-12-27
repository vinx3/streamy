/** `streamy init`: a starter config from what is on this Mac (spec 4.4). */
import type { AppInfo } from '@streamy/types';

const VSCODE = 'com.microsoft.VSCode';

interface Slot {
  readonly yaml: string;
}

const flow = (o: Record<string, string | number | boolean | readonly number[]>): string =>
  `{ ${Object.entries(o)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.join(', ')}]` : String(v)}`)
    .join(', ')} }`;

const quote = (s: string): string => JSON.stringify(s);

function keyLine(at: readonly [number, number], body: string): string {
  return `          - { at: [${at[0]}, ${at[1]}], ${body} }`;
}

function pages(
  slots: readonly Slot[],
  cols: number,
  rows: number,
  titles: readonly string[],
  idBase: readonly string[],
): string {
  const per = cols * rows;
  const out: string[] = [];
  for (let p = 0; p * per < slots.length; p++) {
    out.push(`      - id: ${idBase[p] ?? `page${p + 1}`}`);
    out.push(`        title: ${titles[p] ?? `Page ${p + 1}`}`);
    out.push('        keys:');
    slots.slice(p * per, (p + 1) * per).forEach((s, i) => {
      out.push(keyLine([i % cols, Math.floor(i / cols)], s.yaml));
    });
  }
  return out.join('\n');
}

/**
 * The starter never enables `core.shell` and has no shell, URL, hotkey or multi-action keys.
 * `dockApps` should be the first Dock apps (or running apps when the Dock is empty).
 */
export function starterConfig(env: { dockApps: readonly AppInfo[]; hasVsCode: boolean }): string {
  const apps = env.dockApps.slice(0, 5);
  const slots: Slot[] = [
    ...apps.map((a) => ({
      yaml: `tile: core.app, with: ${flow({ app: quote(a.bundleId) })}`,
    })),
    { yaml: `tile: core.clock, with: ${flow({ format: quote('%H:%M') })}` },
    { yaml: `tile: core.pomodoro, with: ${flow({ work: 25, rest: 5 })}` },
    { yaml: `tile: core.stats, with: ${flow({ metric: 'cpu', history: 30 })}` },
    { yaml: `tile: core.media, with: ${flow({ control: 'playPause' })}` },
    { yaml: `tile: core.volume, with: ${flow({ toggleMute: true })}` },
    { yaml: `tile: core.brightness, with: ${flow({ step: -20 })}` },
    { yaml: `tile: core.brightness, with: ${flow({ step: 20 })}` },
  ];

  const lines: string[] = [
    '# streamy starter config. Edit by hand or from the editor; comments are preserved.',
    '# Shell actions are off by default: enable them with `settings: { core: { shell: true } }`.',
    'version: 1',
    '',
    'device:',
    '  port: auto                    # or /dev/cu.usbserial-110',
    '  maxBaud: 500000',
    '  rotation: 0                   # 0 = USB connector on the right edge; 180 flips',
    '  brightness: 80',
    '  idle: { dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 }',
    '',
    'theme: obsidian',
    'plugins: [core]',
    'switching: { mode: auto, debounceMs: 150 }',
    '',
    'profiles:',
    '  - id: desk',
    '    name: Desk',
    '    grid: [3, 3]',
    '    pages:',
    pages(slots, 3, 3, ['Desk', 'Controls'], ['home', 'controls']),
  ];
  if (env.hasVsCode) {
    lines.push(
      '',
      '  - id: code',
      '    name: Code',
      '    tone: azure',
      `    when: [{ app: ${VSCODE} }]`,
      '    grid: [3, 3]',
      '    pages:',
      '      - id: main',
      '        keys:',
      keyLine([0, 0], `tile: core.app, with: ${flow({ app: quote(VSCODE) })}`),
      keyLine([1, 0], `tile: core.stats, with: ${flow({ metric: 'cpu', history: 30 })}`),
      keyLine([2, 0], `tile: core.stats, with: ${flow({ metric: 'mem', history: 30 })}`),
      keyLine([0, 1], `tile: core.pomodoro, with: ${flow({ work: 25, rest: 5 })}`),
    );
  }
  lines.push(
    '',
    'offline:',
    '  id: offline',
    '  grid: [3, 3]',
    '  keys:',
    `    - { at: [0, 0], span: [3, 1], tile: core.clock, with: { format: ${quote('%H:%M')}, size: xxl }, offline: keep }`,
    '    - { at: [0, 1], tile: core.pomodoro, with: { work: 25, rest: 5 }, offline: keep }',
    '    - { at: [0, 2], tile: core.brightness, with: { step: -20 }, offline: keep }',
    '    - { at: [2, 2], tile: core.brightness, with: { step: 20 }, offline: keep }',
    '',
  );
  return lines.join('\n');
}
