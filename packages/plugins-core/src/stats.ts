/** System statistics: pure parsers plus a sampler over injected sources (spec 4.7 "Stats"). */
import type { ExecResult } from '@streamy/sdk';

export interface CpuTimes {
  readonly idle: number;
  readonly total: number;
}

/** CPU busy percent between two samples of summed core times. */
export function cpuPercent(prev: CpuTimes, next: CpuTimes): number {
  const total = next.total - prev.total;
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (1 - (next.idle - prev.idle) / total) * 100));
}

/** Memory in use (active + wired + compressor) as a percent of `totalBytes`. */
export function parseVmStat(out: string, totalBytes: number): number | undefined {
  const size = Number(/page size of (\d+) bytes/.exec(out)?.[1] ?? 16384);
  const pages = (label: string): number => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?`, 'm').exec(out);
    return m ? Number(m[1]) : 0;
  };
  const used =
    pages('Pages active') + pages('Pages wired down') + pages('Pages occupied by compressor');
  if (used === 0 || totalBytes <= 0) return undefined;
  return Math.min(100, ((used * size) / totalBytes) * 100);
}

export interface Battery {
  readonly percent: number;
  readonly charging: boolean;
  readonly onAc: boolean;
}

/** `pmset -g batt`; undefined on a desktop Mac. */
export function parsePmsetBatt(out: string): Battery | undefined {
  const m = /(\d+)%;\s*([a-z ]+?)(?:;|$)/im.exec(out);
  if (!m) return undefined;
  const state = (m[2] ?? '').toLowerCase();
  return {
    percent: Number(m[1]),
    charging: state === 'charging' || state === 'finishing charge',
    onAc: /AC Power/.test(out),
  };
}

/** Total in + out bytes of every non-loopback interface (`netstat -ib`, one row per link). */
export function parseNetstat(out: string): number {
  let total = 0;
  for (const line of out.split('\n')) {
    if (!line.includes('<Link#')) continue;
    const t = line.trim().split(/\s+/);
    if (t[0] === undefined || t[0].startsWith('lo')) continue;
    const ibytes = Number(t[t.length - 5]);
    const obytes = Number(t[t.length - 2]);
    if (Number.isFinite(ibytes) && Number.isFinite(obytes)) total += ibytes + obytes;
  }
  return total;
}

export interface StatsSources {
  cpus(): CpuTimes;
  totalMem(): number;
  exec(cmd: readonly string[]): Promise<ExecResult>;
  nowMs(): number;
}

export interface Sample {
  cpu?: number;
  mem?: number;
  /** bytes per second since the previous sample */
  net?: number;
}

export class StatsSampler {
  private prevCpu: CpuTimes | undefined;
  private prevNet: { bytes: number; at: number } | undefined;

  constructor(private readonly src: StatsSources) {}

  async sample(): Promise<Sample> {
    const out: Sample = {};
    const cpu = this.src.cpus();
    if (this.prevCpu) out.cpu = cpuPercent(this.prevCpu, cpu);
    this.prevCpu = cpu;

    const vm = await this.src.exec(['vm_stat']);
    if (vm.code === 0) {
      const mem = parseVmStat(vm.stdout, this.src.totalMem());
      if (mem !== undefined) out.mem = mem;
    }
    const ns = await this.src.exec(['netstat', '-ib']);
    if (ns.code === 0) {
      const bytes = parseNetstat(ns.stdout);
      const at = this.src.nowMs();
      if (this.prevNet && at > this.prevNet.at) {
        const rate = ((bytes - this.prevNet.bytes) * 1000) / (at - this.prevNet.at);
        out.net = Math.max(0, rate);
      }
      this.prevNet = { bytes, at };
    }
    return out;
  }

  async battery(): Promise<Battery | undefined> {
    const r = await this.src.exec(['pmset', '-g', 'batt']);
    return r.code === 0 ? parsePmsetBatt(r.stdout) : undefined;
  }
}

/** `1234567` -> `1.2M` for the net tile. */
export function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1e6) return `${(bytesPerSec / 1e6).toFixed(1)}M`;
  if (bytesPerSec >= 1e3) return `${Math.round(bytesPerSec / 1e3)}K`;
  return `${Math.round(bytesPerSec)}B`;
}
