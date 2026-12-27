import { describe, expect, it } from '@jest/globals';
import type { Logger } from '@streamy/types';
import { ShellBridge, mediaScript } from './bridge.js';
import { browserUrlScript, parseBrowserUrl } from './browser-url.js';
import type { ExecOptions, ExecResult, Runner } from './exec.js';
import { chordScript, parseChord, typeScript } from './keys.js';
import {
  classifyKeyProbe,
  parseAppInfo,
  parseDockApps,
  parseMdfindApps,
  parseScreenLocked,
  parseVolumeSettings,
} from './parse.js';

const log: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
const ok = (stdout = '', stderr = '', code = 0): ExecResult => ({
  code,
  stdout,
  stderr,
  timedOut: false,
});

interface Call {
  file: string;
  args: readonly string[];
  opts: ExecOptions | undefined;
}
function fakeRunner(reply: (c: Call) => ExecResult): { run: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const run: Runner = (file, args, opts) => {
    const c = { file, args, opts };
    calls.push(c);
    return Promise.resolve(reply(c));
  };
  return { run, calls };
}

describe('keys', () => {
  it('maps named keys to key codes and characters to keystroke', () => {
    expect(chordScript('cmd+shift+p')).toBe(
      'tell application "System Events" to keystroke "p" using {command down, shift down}',
    );
    expect(chordScript('ctrl+grave')).toContain('key code 50 using {control down}');
    expect(chordScript('f5')).toBe('tell application "System Events" to key code 96');
    expect(parseChord('cmd++').key).toEqual({ char: '+' });
    expect(() => parseChord('hyper+x')).toThrow(/modifier/);
  });
  it('escapes text and joins lines with Return', () => {
    expect(typeScript('a"b\nc')).toBe(
      'tell application "System Events"\n  keystroke "a\\"b"\n  key code 36\n  keystroke "c"\nend tell',
    );
    expect(typeScript('')).toBe('');
  });
});

describe('parsers', () => {
  it('volume settings', () => {
    expect(
      parseVolumeSettings('output volume:31, input volume:54, alert volume:100, output muted:true'),
    ).toEqual({ level: 31, muted: true });
  });
  it('lsappinfo', () => {
    expect(
      parseAppInfo(
        '"CFBundleIdentifier"="com.apple.finder"\n"LSDisplayName"="Finder"\n' +
          '"LSBundlePath"="/System/Library/CoreServices/Finder.app"',
      ),
    ).toEqual({
      bundleId: 'com.apple.finder',
      name: 'Finder',
      path: '/System/Library/CoreServices/Finder.app',
    });
    expect(parseAppInfo('')).toBeUndefined();
  });
  it('lsappinfo new format', () => {
    expect(
      parseAppInfo(
        '"Spotify" ASN:0x0-0x7a17a1: (in front)\n' +
          '    bundleID="com.spotify.client"\n' +
          '    bundle path="/Applications/Spotify.app"\n',
      ),
    ).toEqual({
      bundleId: 'com.spotify.client',
      name: 'Spotify',
      path: '/Applications/Spotify.app',
    });
    expect(parseAppInfo('"Odd" ASN:0x0-0x1:\n')).toBeUndefined();
  });
  it('lsappinfo new format with spaces and quotes in the name', () => {
    expect(
      parseAppInfo(
        '"Say "Hi" App" ASN:0x0-0x2: \n    bundleID="com.example.hi"\n' +
          '    bundle path="/Applications/Say Hi.app"',
      ),
    ).toEqual({
      bundleId: 'com.example.hi',
      name: 'Say "Hi" App',
      path: '/Applications/Say Hi.app',
    });
  });
  it('mdfind apps are de-duplicated and sorted', () => {
    const out = [
      '/Applications/Safari.app   kMDItemCFBundleIdentifier = com.apple.Safari',
      '/Applications/Another/Safari.app   kMDItemCFBundleIdentifier = com.apple.Safari',
      '/Applications/Ghostty.app   kMDItemCFBundleIdentifier = com.mitchellh.ghostty',
      '/Applications/X.app   kMDItemCFBundleIdentifier = (null)',
    ].join('\n');
    expect(parseMdfindApps(out).map((a) => a.name)).toEqual(['Ghostty', 'Safari']);
  });
  it('dock apps', () => {
    const out = `(
        {
        "tile-data" =         {
            "bundle-identifier" = "com.google.Chrome";
            "file-data" =             {
                "_CFURLString" = "file:///Applications/Google%20Chrome.app/";
            };
            "file-label" = "Google Chrome";
        };
    },
        {
        "tile-data" =         {
            "bundle-identifier" = "com.mitchellh.ghostty";
            "file-label" = Ghostty;
        };
    })`;
    expect(parseDockApps(out)).toEqual([
      {
        bundleId: 'com.google.Chrome',
        name: 'Google Chrome',
        path: '/Applications/Google Chrome.app',
      },
      { bundleId: 'com.mitchellh.ghostty', name: 'Ghostty', path: '' },
    ]);
  });
  it('lock state and TCC probe', () => {
    expect(parseScreenLocked('"CGSSessionScreenIsLocked"=Yes')).toBe(true);
    expect(parseScreenLocked('"x"=1')).toBe(false);
    expect(classifyKeyProbe(0, '').accessibility).toBe('granted');
    expect(classifyKeyProbe(1, 'osascript is not allowed to send keystrokes. (1002)')).toEqual({
      accessibility: 'denied',
      automation: 'granted',
    });
    expect(classifyKeyProbe(1, 'Not authorized to send Apple events (-1743)').automation).toBe(
      'denied',
    );
    expect(classifyKeyProbe(1, 'boom').automation).toBe('unknown');
  });
});

describe('ShellBridge (fake runner)', () => {
  it('launch, openUrl', async () => {
    const f = fakeRunner(() => ok());
    const b = new ShellBridge({ log, run: f.run });
    await b.launch('com.apple.Safari');
    await b.launch('com.apple.Safari', { activate: false });
    await b.openUrl('http://localhost:3000', { app: 'com.apple.Safari' });
    expect(f.calls.map((c) => [c.file, ...c.args])).toEqual([
      ['/usr/bin/open', '-b', 'com.apple.Safari'],
      ['/usr/bin/open', '-g', '-b', 'com.apple.Safari'],
      ['/usr/bin/open', '-b', 'com.apple.Safari', 'http://localhost:3000'],
    ]);
    await expect(b.openUrl('not a url')).rejects.toThrow(/Not a URL/);
  });

  it('sendKeys and typeText feed osascript on stdin', async () => {
    const f = fakeRunner(() => ok());
    const b = new ShellBridge({ log, run: f.run });
    await b.sendKeys('cmd+k');
    await b.typeText('hi');
    expect(f.calls[0]?.file).toBe('/usr/bin/osascript');
    expect(f.calls[0]?.opts?.input).toContain('keystroke "k" using {command down}');
    expect(f.calls[1]?.opts?.input).toContain('keystroke "hi"');
  });

  it('a denied key send rejects with the osascript message', async () => {
    const f = fakeRunner(() => ok('', 'not allowed to send keystrokes (1002)', 1));
    const b = new ShellBridge({ log, run: f.run });
    await expect(b.sendKeys('cmd+k')).rejects.toThrow(/1002/);
  });

  it('media errors when no player runs', async () => {
    const f = fakeRunner(() => ok('none\n'));
    const b = new ShellBridge({ log, run: f.run });
    await expect(b.media('playPause')).rejects.toThrow(/No media app/);
    expect(mediaScript('next')).toContain('tell application "Spotify" to next track');
  });

  it('volume get, delta (clamped) and toggle mute', async () => {
    const scripts: string[] = [];
    const f = fakeRunner((c) => {
      const s = c.opts?.input ?? '';
      if (s === 'get volume settings') {
        return ok('output volume:95, input volume:54, alert volume:100, output muted:false');
      }
      scripts.push(s);
      return ok();
    });
    const b = new ShellBridge({ log, run: f.run });
    expect(await b.volume()).toEqual({ level: 95, muted: false });
    await b.setVolume({ delta: 20 });
    await b.setVolume({ muted: 'toggle' });
    await b.setVolume({ level: 40, muted: false });
    expect(scripts).toEqual([
      'set volume output volume 100',
      'set volume output muted true',
      'set volume output volume 40\nset volume output muted false',
    ]);
  });

  it('frontmost polling reports changes once', async () => {
    let id = 'com.apple.finder';
    const f = fakeRunner((c) =>
      c.args[0] === 'front'
        ? ok('ASN:0x0-0x1:\n')
        : ok(`"CFBundleIdentifier"="${id}"\n"LSDisplayName"="N"\n"LSBundlePath"="/A.app"`),
    );
    const b = new ShellBridge({ log, run: f.run });
    const seen: string[] = [];
    const d = b.onFrontmost((a) => seen.push(a.bundleId));
    await b.pollFrontmost();
    await b.pollFrontmost();
    id = 'com.apple.Safari';
    await b.pollFrontmost();
    d.dispose();
    expect(seen).toEqual(['com.apple.finder', 'com.apple.Safari']);
    expect(b.frontmost()?.bundleId).toBe('com.apple.Safari');
  });

  it('session poll emits lock then unlock', async () => {
    let locked = false;
    const f = fakeRunner(() => ok(locked ? '"CGSSessionScreenIsLocked"=Yes' : ''));
    const b = new ShellBridge({ log, run: f.run });
    const ev: string[] = [];
    const d = b.onSession((e) => ev.push(e));
    await b.pollSession();
    locked = true;
    await b.pollSession();
    locked = false;
    await b.pollSession();
    d.dispose();
    expect(ev).toEqual(['lock', 'unlock']);
  });

  it('permissions reports the grantee', async () => {
    const f = fakeRunner(() => ok('', 'x (-1743)', 1));
    const b = new ShellBridge({ log, run: f.run, env: { TERM_PROGRAM: 'ghostty' } });
    expect(await b.permissions()).toEqual({
      accessibility: 'unknown',
      automation: 'denied',
      grantee: 'ghostty',
    });
  });

  it('dockApps and installedApps use the parsers', async () => {
    const f = fakeRunner((c) =>
      c.file.endsWith('mdfind')
        ? ok('/Applications/Safari.app   kMDItemCFBundleIdentifier = com.apple.Safari\n')
        : ok('"tile-data" = { "bundle-identifier" = "a.b"; "file-label" = AB; };'),
    );
    const b = new ShellBridge({ log, run: f.run });
    expect((await b.installedApps())[0]?.bundleId).toBe('com.apple.Safari');
    expect((await b.dockApps())[0]?.bundleId).toBe('a.b');
  });
});

describe('browser url', () => {
  it('table and parser', () => {
    expect(browserUrlScript('com.google.Chrome')).toContain('Google Chrome');
    expect(browserUrlScript('company.thebrowser.Browser')).toContain('"Arc"');
    expect(browserUrlScript('com.apple.Safari')).toContain('front document');
    expect(browserUrlScript('com.apple.finder')).toBeUndefined();
    expect(parseBrowserUrl('https://meet.google.com/abc\n')).toBe('https://meet.google.com/abc');
    expect(parseBrowserUrl('missing value')).toBeUndefined();
    expect(parseBrowserUrl('')).toBeUndefined();
    expect(parseBrowserUrl('execution error: no window')).toBeUndefined();
  });
  it('poll adds the url for a browser and clears it for other apps', async () => {
    let bundle = 'com.google.Chrome';
    let denied = false;
    const run: Runner = (file, args) => {
      if (file.endsWith('osascript')) {
        return Promise.resolve(
          denied ? ok('', 'not authorized (-1743)', 1) : ok('https://meet.google.com/x\n'),
        );
      }
      if (args[0] === 'front') return Promise.resolve(ok('ASN:0x0-0x1:'));
      return Promise.resolve(ok(`bundleID="${bundle}"\n"X" ASN:0x0-0x1:`));
    };
    const b = new ShellBridge({ log, run, urlPollMs: 0 });
    const seen: (string | undefined)[] = [];
    b.onFrontmost((a) => seen.push(a.url));
    await new Promise((r) => setTimeout(r, 30));
    await b.pollFrontmost();
    await new Promise((r) => setTimeout(r, 30));
    expect(b.frontmost()?.url).toBe('https://meet.google.com/x');
    bundle = 'com.apple.finder';
    await b.pollFrontmost();
    expect(b.frontmost()?.url).toBeUndefined();
    denied = true;
    bundle = 'com.apple.Safari';
    await b.pollFrontmost();
    await new Promise((r) => setTimeout(r, 30));
    expect(b.frontmost()?.url).toBeUndefined();
    expect(seen).toContain('https://meet.google.com/x');
  });
});
