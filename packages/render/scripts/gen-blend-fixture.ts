// Writes fixtures/blend/mix565.json: 4,096 (fg, bg, mix, out) tuples of the normative RGB565 blend
// (spec 2.2) for the C and TS implementations. Deterministic (LCG); edge cases come first.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mix565 } from '../src/blob.js';

const out = resolve(dirname(fileURLToPath(import.meta.url)), '../../../fixtures/blend/mix565.json');
let s = 20261128;
const rnd = (n: number): number => {
  s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
  return Math.floor((s / 0x100000000) * n);
};
const rows: [number, number, number, number][] = [];
const edge = [0x0000, 0xffff, 0xf800, 0x07e0, 0x001f, 0x8410];
for (const fg of edge) {
  for (const bg of edge)
    for (const m of [0, 1, 4, 5, 127, 128, 251, 254, 255])
      rows.push([fg, bg, m, mix565(fg, bg, m)]);
}
while (rows.length < 4096) {
  const fg = rnd(65536);
  const bg = rnd(65536);
  const m = rnd(256);
  rows.push([fg, bg, m, mix565(fg, bg, m)]);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(
  out,
  `${JSON.stringify({ fields: ['fg', 'bg', 'mix', 'out'], tuples: rows.slice(0, 4096) })}\n`,
);
console.log(`wrote ${out}`);
