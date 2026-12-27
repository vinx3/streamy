/** ConfigStore: the daemon's single writer of streamy.yaml (spec 4.4 write path). */
import { createHash } from 'node:crypto';
import { realpathSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Disposable } from '@streamy/types';
import type { Document } from 'yaml';
import {
  ConfigOpError,
  applyOps,
  parseConfigText,
  type ConfigIssue,
  type ConfigOp,
} from './document.js';
import type { Config } from './schema.js';
import { starterConfig } from './starter.js';

export interface LoadedConfig {
  readonly rev: number;
  readonly config: Config;
  readonly yaml: string;
  /** Non-empty when the file on disk is currently invalid and `config` is the last good one. */
  readonly errors: readonly ConfigIssue[];
}

export class ConfigLoadError extends Error {
  constructor(
    readonly path: string,
    readonly issues: readonly ConfigIssue[],
  ) {
    super(
      `Invalid config ${path}: ` +
        issues.map((i) => `${i.line ? `line ${i.line}: ` : ''}${i.path}: ${i.message}`).join('; '),
    );
  }
}
/** A patch whose result does not validate; nothing was written. */
export class ConfigPatchError extends Error {
  constructor(readonly issues: readonly ConfigIssue[]) {
    super(`Patch rejected: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`);
  }
}

export interface ConfigStoreOptions {
  /** Watch the file for hand edits. Default true. */
  readonly watch?: boolean;
  readonly historyKeep?: number;
  readonly now?: () => Date;
}

type Source = 'api' | 'file';
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export class ConfigStore {
  static readonly FILE = 'streamy.yaml';

  private rev = 1;
  private good: LoadedConfig;
  private hash: string;
  private readonly listeners = new Set<(c: LoadedConfig, source: Source) => void>();
  private watcher: FSWatcher | undefined;
  /** Second watcher on the real file's folder when streamy.yaml is a symlink (dotfiles). */
  private linkWatcher: FSWatcher | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly home: string,
    private readonly opts: ConfigStoreOptions,
    first: LoadedConfig,
    hash: string,
  ) {
    this.good = first;
    this.hash = hash;
  }

  get path(): string {
    return join(this.home, ConfigStore.FILE);
  }
  private get historyDir(): string {
    return join(this.home, 'history');
  }

  /** Open `<home>/streamy.yaml`; a missing file is seeded with the starter config. */
  static async open(home: string, opts: ConfigStoreOptions = {}): Promise<ConfigStore> {
    await mkdir(home, { recursive: true });
    const file = join(home, ConfigStore.FILE);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      text = starterConfig({ dockApps: [], hasVsCode: false });
      await atomicWrite(file, text);
    }
    const parsed = parseConfigText(text);
    if (!parsed.config) throw new ConfigLoadError(file, parsed.errors);
    const store = new ConfigStore(
      home,
      opts,
      { rev: 1, config: parsed.config, yaml: text, errors: [] },
      sha(text),
    );
    if (opts.watch !== false) store.startWatching();
    return store;
  }

  current(): LoadedConfig {
    return this.good;
  }

  onChange(cb: (c: LoadedConfig, source: Source) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.linkWatcher?.close();
    this.linkWatcher = undefined;
    if (this.debounce) clearTimeout(this.debounce);
  }

  /** Serialise every mutation so API writes and file reloads never interleave. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private emit(source: Source): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(this.good, source);
      } catch {
        // a listener must not break the store
      }
    }
  }

  private startWatching(): void {
    const changed = (): void => {
      if (this.debounce) clearTimeout(this.debounce);
      this.debounce = setTimeout(() => void this.reload().catch(() => undefined), 60);
      this.debounce.unref();
    };
    try {
      this.watcher = fsWatch(this.home, (_ev, name) => {
        if (name !== null && name !== ConfigStore.FILE) return;
        changed();
      });
      this.watcher.unref();
    } catch {
      // watching is best effort; `reload()` still works
    }
    // When streamy.yaml is a symlink (for example into a dotfiles repo), edits made to the real
    // file (a `git pull`) do not touch the home folder, so watch the real file's folder too.
    try {
      const real = realpathSync(this.path);
      if (dirname(real) !== realpathSync(this.home)) {
        const realName = basename(real);
        this.linkWatcher = fsWatch(dirname(real), (_ev, name) => {
          if (name !== null && name !== realName) return;
          changed();
        });
        this.linkWatcher.unref();
      }
    } catch {
      // no file yet, or not watchable: best effort
    }
  }

  /** Re-read the file. Own writes (same hash) are ignored; a good edit bumps `rev`. */
  reload(): Promise<LoadedConfig> {
    return this.exclusive(() => this.reloadLocked());
  }

  private async reloadLocked(): Promise<LoadedConfig> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch {
      return this.good;
    }
    const h = sha(text);
    if (h === this.hash) return this.good;
    this.hash = h;
    const parsed = parseConfigText(text);
    if (parsed.config) {
      this.rev += 1;
      this.good = { rev: this.rev, config: parsed.config, yaml: text, errors: [] };
      await this.snapshot(text);
    } else {
      // The last good config stays live; only the error list changes.
      this.good = { ...this.good, errors: parsed.errors };
    }
    this.emit('file');
    return this.good;
  }

  patch(
    baseRev: number,
    ops: readonly ConfigOp[],
  ): Promise<{ rev: number } | { conflict: number }> {
    return this.exclusive(async () => {
      let disk: string | undefined;
      try {
        disk = await readFile(this.path, 'utf8');
      } catch {
        disk = undefined;
      }
      if (baseRev !== this.rev || (disk !== undefined && sha(disk) !== this.hash)) {
        await this.reloadLocked();
        return { conflict: this.rev };
      }
      const doc = parseConfigText(this.good.yaml).doc;
      try {
        applyOps(doc, ops);
      } catch (e) {
        if (e instanceof ConfigOpError) {
          throw new ConfigPatchError([{ path: '(op)', message: e.message }]);
        }
        throw e;
      }
      return this.commit(doc.toString({ lineWidth: 0 }));
    });
  }

  /**
   * Replace the whole file (the editor's YAML tab). Same conflict rule as `patch`; an invalid
   * text throws `ConfigPatchError` with line numbers and nothing is written.
   */
  replaceYaml(baseRev: number, yaml: string): Promise<{ rev: number } | { conflict: number }> {
    return this.exclusive(async () => {
      let disk: string | undefined;
      try {
        disk = await readFile(this.path, 'utf8');
      } catch {
        disk = undefined;
      }
      if (baseRev !== this.rev || (disk !== undefined && sha(disk) !== this.hash)) {
        await this.reloadLocked();
        return { conflict: this.rev };
      }
      return this.commit(yaml);
    });
  }

  /**
   * Edit the YAML document in code (pack installs: comments and flow style that ops cannot
   * express). Same conflict and validation rules as `patch`; `mutate` sees the current config
   * and returns a value handed back with the new rev.
   */
  edit<T>(
    baseRev: number,
    mutate: (doc: Document, config: Config) => T,
  ): Promise<{ rev: number; result: T } | { conflict: number }> {
    return this.exclusive(async () => {
      let disk: string | undefined;
      try {
        disk = await readFile(this.path, 'utf8');
      } catch {
        disk = undefined;
      }
      if (baseRev !== this.rev || (disk !== undefined && sha(disk) !== this.hash)) {
        await this.reloadLocked();
        return { conflict: this.rev };
      }
      const doc = parseConfigText(this.good.yaml).doc;
      const result = mutate(doc, this.good.config);
      const { rev } = await this.commit(doc.toString({ lineWidth: 0 }));
      return { rev, result };
    });
  }

  private async commit(text: string): Promise<{ rev: number }> {
    const parsed = parseConfigText(text);
    if (!parsed.config) throw new ConfigPatchError(parsed.errors);
    await atomicWrite(this.path, text);
    this.hash = sha(text);
    this.rev += 1;
    this.good = { rev: this.rev, config: parsed.config, yaml: text, errors: [] };
    await this.snapshot(text);
    this.emit('api');
    return { rev: this.rev };
  }

  private async snapshot(text: string): Promise<void> {
    await mkdir(this.historyDir, { recursive: true });
    const at = (this.opts.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, '');
    const id = `${String(this.rev).padStart(6, '0')}-${at}`;
    await writeFile(join(this.historyDir, `${id}.yaml`), text);
    const files = (await readdir(this.historyDir)).filter((f) => f.endsWith('.yaml')).sort();
    const keep = this.opts.historyKeep ?? 50;
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      await rm(join(this.historyDir, f), { force: true });
    }
  }

  async history(): Promise<readonly { id: string; at: string; rev: number }[]> {
    let files: string[];
    try {
      files = await readdir(this.historyDir);
    } catch {
      return [];
    }
    const out: { id: string; at: string; rev: number }[] = [];
    for (const f of files) {
      const m = /^(\d+)-(\d{8})T(\d{6})(\d{3})Z\.yaml$/.exec(f);
      if (!m) continue;
      const [, rev, d, t, ms] = m as unknown as [string, string, string, string, string];
      const at = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}.${ms}Z`;
      out.push({ id: f.replace(/\.yaml$/, ''), at, rev: Number(rev) });
    }
    return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.rev - a.rev));
  }

  restore(id: string): Promise<{ rev: number }> {
    return this.exclusive(async () => {
      if (!/^[\w-]+$/.test(id)) throw new ConfigPatchError([{ path: '(id)', message: 'Bad id' }]);
      let text: string;
      try {
        text = await readFile(join(this.historyDir, `${id}.yaml`), 'utf8');
      } catch {
        throw new ConfigPatchError([{ path: '(id)', message: `No snapshot "${id}"` }]);
      }
      return this.commit(text);
    });
  }
}

/**
 * Write through a symlink instead of replacing it: when `file` is a symlink (the config kept in
 * a dotfiles repo), the temp file goes next to the real file and is renamed over that, so the
 * link survives every save.
 */
async function atomicWrite(file: string, text: string): Promise<void> {
  const target = await realpath(file).catch(() => file);
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, target);
}
