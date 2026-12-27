// Font registration with Skia (spec 6.4): Inter 600 (latin + latin-ext) and JetBrains Mono.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { GlobalFonts } from '@napi-rs/canvas';

const require_ = createRequire(import.meta.url);
let done = false;

function filesDir(pkg: string): string {
  return join(dirname(require_.resolve(`${pkg}/package.json`)), 'files');
}

/** Idempotent. Throws if a file cannot be registered. */
export function registerFonts(): void {
  if (done) return;
  const inter = filesDir('@fontsource/inter');
  const mono = filesDir('@fontsource/jetbrains-mono');
  const reg = (path: string, name: string): void => {
    if (!GlobalFonts.registerFromPath(path, name)) throw new Error(`cannot register ${path}`);
  };
  reg(join(inter, 'inter-latin-600-normal.woff'), 'Inter');
  reg(join(inter, 'inter-latin-ext-600-normal.woff'), 'Inter Ext');
  reg(join(mono, 'jetbrains-mono-latin-500-normal.woff'), 'JetBrains Mono');
  reg(join(mono, 'jetbrains-mono-latin-300-normal.woff'), 'JetBrains Mono Light');
  reg(join(mono, 'jetbrains-mono-latin-200-normal.woff'), 'JetBrains Mono Thin');
  done = true;
}

export const INTER_STACK = '"Inter", "Inter Ext", "Apple Color Emoji"';
export const MONO_STACK = '"JetBrains Mono", "Inter", "Apple Color Emoji"';

/** Device fonts 0..4 as host-side stand-ins (spec 6.4). */
export const DEVICE_FONTS: readonly {
  readonly px: number;
  readonly css: string;
  readonly lh: number;
}[] = [
  { px: 16, css: `600 16px ${INTER_STACK}`, lh: 20 },
  { px: 18, css: `600 18px ${INTER_STACK}`, lh: 22 },
  { px: 32, css: '500 32px "JetBrains Mono"', lh: 40 },
  { px: 56, css: '400 56px "JetBrains Mono Light"', lh: 68 },
  { px: 112, css: '400 112px "JetBrains Mono Thin"', lh: 136 },
];
