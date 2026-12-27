// Where the daemon keeps things (spec 4.3): `<home>/streamy.yaml` and `<home>/.streamy/`.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface HomePaths {
  readonly home: string;
  readonly config: string;
  readonly dot: string;
  readonly token: string;
  readonly linkState: string;
  readonly pluginState: (id: string) => string;
  readonly assetCache: string;
  readonly pluginCache: string;
  readonly logs: string;
  readonly daemonLog: string;
  readonly deviceLog: string;
  readonly apiFile: string;
}

export function defaultHome(): string {
  const env = process.env['STREAMY_HOME'];
  return env && env.length > 0 ? resolve(env) : join(homedir(), '.config', 'streamy');
}

export function homePaths(home: string = defaultHome()): HomePaths {
  const dot = join(home, '.streamy');
  return {
    home,
    config: join(home, 'streamy.yaml'),
    dot,
    token: join(dot, 'token'),
    linkState: join(dot, 'state', 'link.json'),
    pluginState: (id) => join(dot, 'state', `${id}.json`),
    assetCache: join(dot, 'cache', 'assets'),
    pluginCache: join(dot, 'cache', 'plugins'),
    logs: join(dot, 'logs'),
    daemonLog: join(dot, 'logs', 'daemon.log'),
    deviceLog: join(dot, 'logs', 'device.log'),
    apiFile: join(dot, 'api.json'),
  };
}

/** The API token, created with mode 0600 on first use. */
export function ensureToken(p: HomePaths): string {
  if (existsSync(p.token)) {
    const t = readFileSync(p.token, 'utf8').trim();
    if (t.length >= 16) return t;
  }
  mkdirSync(p.dot, { recursive: true });
  const t = randomBytes(24).toString('hex');
  writeFileSync(p.token, `${t}\n`, { mode: 0o600 });
  chmodSync(p.token, 0o600);
  return t;
}

export interface LinkStateFile {
  lastBaud?: number;
  badBauds?: number[];
  soakPassed?: boolean;
  lastBootId?: number;
}

export function readLinkState(p: HomePaths): LinkStateFile {
  try {
    const v = JSON.parse(readFileSync(p.linkState, 'utf8')) as unknown;
    return typeof v === 'object' && v !== null ? (v as LinkStateFile) : {};
  } catch {
    return {};
  }
}

export function writeLinkState(p: HomePaths, s: LinkStateFile): void {
  try {
    mkdirSync(join(p.dot, 'state'), { recursive: true });
    writeFileSync(p.linkState, `${JSON.stringify(s, null, 2)}\n`);
  } catch {
    // best effort
  }
}
