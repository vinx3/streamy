#!/usr/bin/env node
// Build the firmware and write the release: ONE merged factory image for offset 0x0 plus
// manifest.json, in firmware/release/. `pnpm fw:release` runs this (needs ESP-IDF at ~/esp).
// The offsets and flash settings come from the build's own flasher_args.json.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fwDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const build = join(fwDir, 'build');
const outDir = join(fwDir, 'release');
const IMAGE = 'streamy-factory.bin';
const BOARD = 'guition-esp32-s3-4848s040';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const home = process.env.HOME ?? '';
const idfEnv =
  `export PATH="${home}/esp/pybin:$PATH"; . "${home}/esp/esp-idf/export.sh" >/dev/null 2>&1; `;
const sh = (cmd, cwd) =>
  execFileSync('sh', ['-c', idfEnv + cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

// The firmware's own version (what the device reports in its hello): firmware/main/app.h.
const header = readFileSync(join(fwDir, 'main', 'app.h'), 'utf8');
const version = /#define\s+SY_FW_VERSION\s+"([^"]+)"/.exec(header)?.[1];
if (!version) throw new Error('SY_FW_VERSION not found in firmware/main/app.h');

console.log(`building firmware ${version} ...`);
execFileSync('sh', ['-c', `${idfEnv} idf.py build`], { cwd: fwDir, stdio: 'inherit' });

const args = JSON.parse(readFileSync(join(build, 'flasher_args.json'), 'utf8'));
const settings = args.flash_settings;
const parts = Object.entries(args.flash_files)
  .map(([offset, file]) => ({ offset: Number(offset), file }))
  .sort((a, b) => a.offset - b.offset);
const names = { 0: 'bootloader', 0x8000: 'partition-table', 0xf000: 'otadata', 0x20000: 'app' };

mkdirSync(outDir, { recursive: true });
const image = join(outDir, IMAGE);
const mergeArgs = [
  '--chip esp32s3 merge_bin',
  `-o "${image}"`,
  `--flash_mode ${settings.flash_mode}`,
  `--flash_freq ${settings.flash_freq}`,
  `--flash_size ${settings.flash_size}`,
  ...parts.map((p) => `0x${p.offset.toString(16)} "${join(build, p.file)}"`),
];
sh(`esptool.py ${mergeArgs.join(' ')}`, fwDir);

const merged = readFileSync(image);
const idf = sh('idf.py --version', fwDir).trim().replace(/^ESP-IDF\s+/, '');
const manifest = {
  version,
  builtAt: new Date().toISOString(),
  idf,
  chip: 'esp32s3',
  flashSize: settings.flash_size,
  board: BOARD,
  image: IMAGE,
  bytes: merged.length,
  sha256: sha256(merged),
  parts: parts.map((p) => {
    const buf = readFileSync(join(build, p.file));
    return {
      name: names[p.offset] ?? p.file,
      offset: `0x${p.offset.toString(16)}`,
      bytes: buf.length,
      sha256: sha256(buf),
    };
  }),
};
writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`wrote ${image} (${statSync(image).size} bytes, sha256 ${manifest.sha256})`);
console.log(`wrote ${join(outDir, 'manifest.json')} (firmware ${version}, ${idf})`);
