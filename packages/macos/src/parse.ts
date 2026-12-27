/** Pure parsers for the output of macOS command line tools. */
import type { AppInfo } from '@streamy/types';

export interface VolumeSettings {
  readonly level: number;
  readonly muted: boolean;
}

/** `output volume:31, input volume:54, alert volume:100, output muted:false` */
export function parseVolumeSettings(out: string): VolumeSettings {
  const level = /output volume:\s*(\d+)/.exec(out)?.[1];
  const muted = /output muted:\s*(true|false)/.exec(out)?.[1];
  return { level: level === undefined ? 0 : Number(level), muted: muted === 'true' };
}

/** `lsappinfo front` -> `ASN:0x0-0xc8dc8d:` */
export function parseAsn(out: string): string | undefined {
  return /ASN:[0-9a-fx-]+:?/i.exec(out)?.[0];
}

/**
 * `lsappinfo info -only bundleid -only name -only bundlepath <asn>`. Two output formats exist:
 * the old `"CFBundleIdentifier"="..."` key/value lines, and the newer
 * `"Name" ASN:0x0-0x1: (in front)` header followed by `bundleID="..."` / `bundle path="..."`.
 */
export function parseAppInfo(out: string): AppInfo | undefined {
  const field = (key: string): string | undefined =>
    new RegExp(`"${key}"="([^"]*)"`).exec(out)?.[1];
  const bundleId = field('CFBundleIdentifier') ?? /\bbundleID="([^"]*)"/.exec(out)?.[1];
  if (bundleId === undefined || bundleId === '') return undefined;
  const headerName = /^\s*"(.*)"\s+ASN:/m.exec(out)?.[1];
  const newPath = /\bbundle path="([^"]*)"/.exec(out)?.[1];
  return {
    bundleId,
    name: field('LSDisplayName') ?? field('CFBundleName') ?? headerName ?? bundleId,
    path: field('LSBundlePath') ?? newPath ?? '',
  };
}

/** `mdfind -attr kMDItemCFBundleIdentifier` lines: `<path>   kMDItemCFBundleIdentifier = <id>` */
export function parseMdfindApps(out: string): AppInfo[] {
  const apps: AppInfo[] = [];
  const seen = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /^(.*?\.app)\s+kMDItemCFBundleIdentifier\s*=\s*(\S.*)$/.exec(line);
    if (!m) continue;
    const path = m[1] ?? '';
    const bundleId = (m[2] ?? '').trim().replace(/^"|"$/g, '');
    if (bundleId === '' || bundleId === '(null)' || seen.has(bundleId)) continue;
    seen.add(bundleId);
    const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.app$/, '');
    apps.push({ bundleId, name: base, path });
  }
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}

function unquote(s: string): string {
  return s.replace(/^"(.*)"$/, '$1');
}

/** `defaults read com.apple.dock persistent-apps` (old-style plist text). */
export function parseDockApps(out: string): AppInfo[] {
  const apps: AppInfo[] = [];
  for (const block of out.split('"tile-data"').slice(1)) {
    const id = /"bundle-identifier"\s*=\s*([^;]+);/.exec(block)?.[1];
    const label = /"file-label"\s*=\s*([^;]+);/.exec(block)?.[1];
    const url = /"_CFURLString"\s*=\s*([^;]+);/.exec(block)?.[1];
    if (id === undefined) continue;
    let path = '';
    if (url !== undefined) {
      const raw = unquote(url.trim())
        .replace(/^file:\/\//, '')
        .replace(/\/$/, '');
      try {
        path = decodeURIComponent(raw);
      } catch {
        path = raw;
      }
    }
    apps.push({
      bundleId: unquote(id.trim()),
      name: label === undefined ? unquote(id.trim()) : unquote(label.trim()),
      path,
    });
  }
  return apps;
}

/** `ioreg -n Root -d1`: the session dictionary has `"CGSSessionScreenIsLocked"=Yes` when locked. */
export function parseScreenLocked(out: string): boolean {
  return /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(out);
}

export type PermState = 'granted' | 'denied' | 'unknown';

/** Classify the stderr of the `key code 60` probe (4.7): 1002 = Accessibility, -1743 = Automation. */
export function classifyKeyProbe(
  code: number,
  stderr: string,
): {
  accessibility: PermState;
  automation: PermState;
} {
  if (code === 0) return { accessibility: 'granted', automation: 'granted' };
  if (/-1743|not authorized to send apple events/i.test(stderr)) {
    return { accessibility: 'unknown', automation: 'denied' };
  }
  if (/\b1002\b|not allowed to send keystrokes|assistive access/i.test(stderr)) {
    return { accessibility: 'denied', automation: 'granted' };
  }
  return { accessibility: 'unknown', automation: 'unknown' };
}
