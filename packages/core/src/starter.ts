// `streamy init`: a developer productivity deck built from the apps actually installed here.
import type { AppInfo } from '@streamy/types';

const EDITORS = ['com.microsoft.VSCode', 'com.todesktop.230313mzl4w4u92', 'dev.zed.Zed'];
const TERMINALS = ['com.mitchellh.ghostty', 'com.googlecode.iterm2', 'dev.warp.Warp-Stable'];
const BROWSERS = [
  'com.google.Chrome',
  'company.thebrowser.Browser',
  'org.mozilla.firefox',
  'com.apple.Safari',
];

export interface StarterEnv {
  readonly installed: readonly AppInfo[];
  /** Device path, or 'auto'. */
  readonly port: string;
}

const pick = (ids: readonly string[], have: ReadonlySet<string>, fallback: string): string =>
  ids.find((id) => have.has(id)) ?? fallback;

export function developerStarter(env: StarterEnv): string {
  const have = new Set(env.installed.map((a) => a.bundleId));
  const editor = pick(EDITORS, have, 'com.apple.TextEdit');
  const term = pick(TERMINALS, have, 'com.apple.Terminal');
  const browser = pick(BROWSERS, have, 'com.apple.Safari');
  const codeProfile = have.has('com.microsoft.VSCode')
    ? `
  # Shown automatically while VS Code is the frontmost app.
  - id: code
    name: Code
    tone: azure
    when: [{ app: com.microsoft.VSCode }]
    grid: [3, 3]
    pages:
      - id: main
        title: VS Code
        keys:
          - { id: palette, at: [0, 0], do: core.hotkey, with: { keys: cmd+shift+p },
              face: { icon: lucide:command, label: Palette } }
          - { id: files, at: [1, 0], do: core.hotkey, with: { keys: cmd+p },
              face: { icon: lucide:file-search, label: Files } }
          - { id: term, at: [2, 0], do: core.hotkey, with: { keys: ctrl+grave },
              face: { icon: lucide:terminal, label: Terminal } }
          - { id: side, at: [0, 1], do: core.hotkey, with: { keys: cmd+b },
              face: { icon: lucide:panel-left, label: Sidebar } }
          - { id: clock, at: [1, 1], tile: core.clock, with: { format: "%H:%M" } }
          - { id: cpu, at: [2, 1], tile: core.stats, with: { metric: cpu, history: 30 } }
          - { id: debug, at: [0, 2], do: core.hotkey, with: { keys: f5 },
              face: { icon: lucide:play, label: Debug, tone: mint } }
          - { id: pomo, at: [1, 2], tile: core.pomodoro, with: { work: 25, rest: 5 } }
          - { id: find, at: [2, 2], do: core.hotkey, with: { keys: cmd+shift+f },
              face: { icon: lucide:search, label: Search } }
`
    : '';
  return `# streamy deck config. Saved edits reach the device in about a second.
# Docs: README.md in the streamy repo. Validate with: streamy validate
version: 1
device:
  port: ${env.port}
  maxBaud: 500000
  rotation: 0            # 0 = USB connector on the right edge
  brightness: 80
  idle: { dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 }
theme: obsidian
plugins: [core]
settings:
  core: { shell: true }  # shell keys are opt-in
switching: { mode: auto, debounceMs: 150 }

profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
    pages:
      - id: home
        title: Desk
        keys:
          - { id: editor, at: [0, 0], tile: core.app, with: { app: ${editor} } }
          - { id: terminal, at: [1, 0], tile: core.app, with: { app: ${term} } }
          - { id: browser, at: [2, 0], tile: core.app, with: { app: ${browser} } }
          - { id: clock, at: [0, 1], tile: core.clock, with: { format: "%H:%M" } }
          - { id: pomo, at: [1, 1], tile: core.pomodoro, with: { work: 25, rest: 5 } }
          - { id: cpu, at: [2, 1], tile: core.stats, with: { metric: cpu, history: 30 } }
          - id: log
            at: [0, 2]
            do: core.shell
            with:
              run: echo "$(date '+%Y-%m-%d %H:%M:%S') shell key pressed" >> /tmp/streamy-shell.log
              showOutput: false
            face: { icon: lucide:terminal, label: Log time, tone: mint }
          - { id: play, at: [1, 2], tile: core.media, with: { control: playPause } }
          - { id: more, at: [2, 2], do: core.nav, with: { page: tools },
              face: { icon: lucide:chevron-right, label: More, tone: violet } }
      - id: tools
        title: Tools
        keys:
          - { id: github, at: [0, 0], do: core.url, with: { url: "https://github.com" },
              face: { icon: lucide:globe, label: GitHub, tone: cyan } }
          - { id: spotlight, at: [1, 0], do: core.hotkey, with: { keys: cmd+space },
              face: { icon: lucide:search, label: Spotlight } }
          - id: sound
            at: [2, 0]
            do: core.volume
            with: { toggleMute: true }
            face: { icon: lucide:volume-2, label: Sound, tone: azure }
            states:
              - { when: "media:muted", set: { icon: lucide:volume-x, label: Muted, tone: rose,
                                              active: true } }
          - id: focus
            at: [0, 1]
            do: core.multi
            with:
              steps:
                - { do: core.launch, with: { app: ${editor} } }
                - { delay: 400 }
                - { do: core.shell, with: { run: "echo \\"$(date '+%H:%M:%S') focus\\" >> /tmp/streamy-shell.log" } }
            face: { icon: lucide:layers, label: Focus, tone: orchid }
          - { id: mem, at: [1, 1], tile: core.stats, with: { metric: mem, history: 30 } }
          - { id: vol-up, at: [2, 1], do: core.volume, with: { delta: 6 },
              face: { icon: lucide:volume-2, label: Vol +, tone: azure } }
          - { id: dim, at: [0, 2], tile: core.brightness, with: { step: -20 } }
          - { id: back, at: [1, 2], do: core.nav, with: { back: true },
              face: { icon: lucide:arrow-left, label: Back } }
          - { id: bright, at: [2, 2], tile: core.brightness, with: { step: 20 } }
${codeProfile}`;
}

export const STARTER_PLUGIN = `// An example user plugin. List it in streamy.yaml: plugins: [core, ./plugins/hello.tsx]
import { definePlugin, Tile, Icon, Label } from '@streamy/sdk';
import { z } from 'zod';

export default definePlugin({
  id: 'hello',
  name: 'Hello',
  version: '0.1.0',
  engine: '^0.1',
  setup(ctx) {
    ctx.tile({
      id: 'counter',
      title: 'Counter',
      params: z.object({ label: z.string().default('Taps') }),
      initial: () => ({ n: 0 }),
      view: ({ state, params }) =>
        Tile({
          tone: 'lime',
          children: [Icon({ src: 'lucide:hand' }), Label({ children: \`\${params.label} \${state.n}\` })],
        }),
      on: {
        tap: (tile) => {
          tile.setState((s) => ({ n: s.n + 1 }));
          return { ok: true };
        },
      },
    });
  },
});
`;
