// Reading Claude Code transcripts (JSONL under ~/.claude/projects/<encoded-cwd>/**/*.jsonl).
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { costOf, modelKey, type Usage } from './pricing.js';

export const defaultProjectsDir = (): string => join(homedir(), '.claude', 'projects');

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** One parsed assistant line that carries usage. */
export interface AssistantEntry {
  readonly model: string;
  readonly usage: Usage;
  readonly messageId: string | undefined;
  readonly requestId: string | undefined;
  readonly timestampMs: number;
  readonly cwd: string | undefined;
  readonly sidechain: boolean;
}

/** Parse one JSONL line; undefined for anything that is not an assistant message with usage. */
export function parseAssistantLine(line: string): AssistantEntry | undefined {
  if (line.trim() === '') return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObj(raw)) return undefined;
  const message = raw['message'];
  if (!isObj(message)) return undefined;
  if (raw['type'] !== 'assistant' && message['role'] !== 'assistant') return undefined;
  const u = message['usage'];
  const model = str(message['model']);
  if (!isObj(u) || model === undefined || model.startsWith('<')) return undefined;
  const cc = isObj(u['cache_creation']) ? u['cache_creation'] : undefined;
  const w5 = cc ? num(cc['ephemeral_5m_input_tokens']) : 0;
  const w1 = cc ? num(cc['ephemeral_1h_input_tokens']) : 0;
  const created = num(u['cache_creation_input_tokens']);
  const usage: Usage = {
    input: num(u['input_tokens']),
    output: num(u['output_tokens']),
    cacheWrite5m: cc && w5 + w1 > 0 ? w5 : created,
    cacheWrite1h: cc && w5 + w1 > 0 ? w1 : 0,
    cacheRead: num(u['cache_read_input_tokens']),
    fast: u['speed'] === 'fast',
  };
  const ts = typeof raw['timestamp'] === 'string' ? Date.parse(raw['timestamp']) : Number.NaN;
  return {
    model,
    usage,
    messageId: str(message['id']),
    requestId: str(raw['requestId']),
    timestampMs: ts,
    cwd: str(raw['cwd']),
    sidechain: raw['isSidechain'] === true,
  };
}

const totalTokens = (u: Usage): number =>
  u.input + u.output + u.cacheWrite5m + u.cacheWrite1h + u.cacheRead;

// ---------------------------------------------------------------------------- context of a session

export interface SessionContext {
  readonly tokens: number;
  readonly model: string;
}

const TAIL_BYTES = 512 * 1024;

/** Context fill of the last main-thread assistant message in the transcript tail. */
export async function readContext(
  file: string,
  tailBytes: number = TAIL_BYTES,
): Promise<SessionContext | undefined> {
  let fh;
  try {
    fh = await open(file, 'r');
    const { size } = await fh.stat();
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // a partial first line
    for (let i = lines.length - 1; i >= 0; i--) {
      const e = parseAssistantLine(lines[i] ?? '');
      if (!e || e.sidechain) continue;
      const u = e.usage;
      return {
        tokens: u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h + u.output,
        model: e.model,
      };
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

// -------------------------------------------------------------------------------- daily spend

export interface SpendLine {
  readonly name: string;
  readonly usd: number;
  readonly tokens: number;
}

export interface SpendSummary {
  readonly totalUsd: number;
  readonly tokens: number;
  /** Tokens of models that have no price (not in `totalUsd`). */
  readonly unpricedTokens: number;
  readonly byProject: readonly SpendLine[];
  readonly byModel: readonly SpendLine[];
}

export const EMPTY_SPEND: SpendSummary = {
  totalUsd: 0,
  tokens: 0,
  unpricedTokens: 0,
  byProject: [],
  byModel: [],
};

interface Counted {
  readonly file: string;
  readonly project: string;
  readonly model: string;
  readonly usd: number | null;
  readonly tokens: number;
}

interface FileState {
  ino: number;
  offset: number;
}

export interface DailySpendOptions {
  /** `~/.claude/projects` by default. */
  readonly root?: string;
  readonly now?: () => number;
}

const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

async function jsonlFiles(dir: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await jsonlFiles(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

/** Incremental reader: each file is read from its last byte offset, caches reset at midnight. */
export class DailySpend {
  private readonly root: string;
  private readonly now: () => number;
  private day = -1;
  private files = new Map<string, FileState>();
  private counted = new Map<string, Counted>();

  constructor(opts: DailySpendOptions = {}) {
    this.root = opts.root ?? defaultProjectsDir();
    this.now = opts.now ?? Date.now;
  }

  async refresh(): Promise<SpendSummary> {
    const t = this.now();
    const dayStart = startOfDay(t);
    if (dayStart !== this.day) {
      this.day = dayStart;
      this.files.clear();
      this.counted.clear();
    }
    const dayEnd = new Date(dayStart).setDate(new Date(dayStart).getDate() + 1);
    for (const file of await jsonlFiles(this.root)) {
      try {
        const st = await stat(file);
        if (st.mtimeMs < dayStart) continue;
        await this.readFile(file, st.ino, st.size, dayStart, dayEnd);
      } catch {
        // the file vanished or is unreadable: skip it this round
      }
    }
    return this.summary();
  }

  private async readFile(
    file: string,
    ino: number,
    size: number,
    dayStart: number,
    dayEnd: number,
  ): Promise<void> {
    let st = this.files.get(file);
    if (st && (st.ino !== ino || size < st.offset)) {
      for (const [k, c] of this.counted) if (c.file === file) this.counted.delete(k);
      st = undefined;
    }
    st ??= { ino, offset: 0 };
    this.files.set(file, st);
    if (size === st.offset) return;
    const fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(size - st.offset);
      const { bytesRead } = await fh.read(buf, 0, buf.length, st.offset);
      const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (end < 0) return; // no complete line yet
      let pos = st.offset;
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        this.add(file, line, pos, dayStart, dayEnd);
        pos += Buffer.byteLength(line) + 1;
      }
      st.offset += end + 1;
    } finally {
      await fh.close();
    }
  }

  private add(file: string, line: string, pos: number, dayStart: number, dayEnd: number): void {
    const e = parseAssistantLine(line);
    if (!e || !(e.timestampMs >= dayStart && e.timestampMs < dayEnd)) return;
    const key =
      e.messageId !== undefined || e.requestId !== undefined
        ? `${e.messageId ?? ''}:${e.requestId ?? ''}`
        : `${file}:${pos}`;
    const tokens = totalTokens(e.usage);
    const prev = this.counted.get(key);
    if (prev && prev.tokens >= tokens) return; // keep the fullest copy of a streamed message
    const project = e.cwd ? basename(e.cwd) || e.cwd : projectFromPath(this.root, file);
    this.counted.set(key, { file, project, model: e.model, usd: costOf(e.model, e.usage), tokens });
  }

  private summary(): SpendSummary {
    let totalUsd = 0;
    let tokens = 0;
    let unpriced = 0;
    const projects = new Map<string, { usd: number; tokens: number }>();
    const models = new Map<string, { usd: number; tokens: number }>();
    const bump = (m: Map<string, { usd: number; tokens: number }>, k: string, c: Counted): void => {
      const cur = m.get(k) ?? { usd: 0, tokens: 0 };
      cur.usd += c.usd ?? 0;
      cur.tokens += c.tokens;
      m.set(k, cur);
    };
    for (const c of this.counted.values()) {
      tokens += c.tokens;
      if (c.usd === null) unpriced += c.tokens;
      else totalUsd += c.usd;
      bump(projects, c.project, c);
      bump(models, modelName(c.model), c);
    }
    const lines = (m: Map<string, { usd: number; tokens: number }>): SpendLine[] =>
      [...m]
        .map(([name, v]) => ({ name, ...v }))
        .sort((a, b) => b.usd - a.usd || b.tokens - a.tokens);
    return {
      totalUsd,
      tokens,
      unpricedTokens: unpriced,
      byProject: lines(projects),
      byModel: lines(models),
    };
  }
}

/** Group dated ids under their table key; unknown models keep their id without `[1m]`. */
const modelName = (model: string): string => modelKey(model) ?? model.replace(/\[.*\]$/, '');

function projectFromPath(root: string, file: string): string {
  const rel = file.slice(root.length + 1).split('/')[0];
  return rel ? (rel.split('-').filter(Boolean).pop() ?? rel) : 'unknown';
}
