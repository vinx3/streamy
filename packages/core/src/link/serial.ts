// ByteDuplex over a real serial port (node-serialport 13). Spec 1.2: open at 115200 8N1 with no
// flow control and `hupcl: false`, never touch the modem lines before the open completes, and
// clear DTR and RTS together in ONE `set` call (the darwin binding issues a single TIOCMSET).
// Setting DTR alone pulls GPIO0 (LCD R4, a strapping pin) low through the auto-reset transistor.
import type { ByteDuplex } from '@streamy/protocol';
import type { Disposable } from '@streamy/types';

/** The slice of node-serialport's `SerialPort` this module uses (so tests can fake it). */
export interface PortLike {
  readonly isOpen: boolean;
  open(cb: (err: Error | null) => void): void;
  write(data: Buffer): boolean;
  update(opts: { baudRate: number }, cb: (err: Error | null) => void): void;
  set(lines: { rts: boolean; dtr: boolean }, cb: (err: Error | null) => void): void;
  close(cb: (err: Error | null) => void): void;
  on(ev: 'data', cb: (b: Buffer) => void): unknown;
  on(ev: 'close' | 'error', cb: (e?: Error) => void): unknown;
}

export interface PortOpenOptions {
  readonly path: string;
  readonly baudRate: 115200;
  readonly dataBits: 8;
  readonly parity: 'none';
  readonly stopBits: 1;
  readonly rtscts: false;
  readonly hupcl: false;
  readonly lock: true;
  readonly autoOpen: false;
}

export type PortFactory = (opts: PortOpenOptions) => PortLike;

export function portOptions(path: string): PortOpenOptions {
  return {
    path,
    baudRate: 115200,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    rtscts: false,
    hupcl: false,
    lock: true,
    autoOpen: false,
  };
}

export interface SerialDuplex extends ByteDuplex {
  readonly path: string;
  onClose(cb: (err?: Error) => void): void;
}

export async function openSerialDuplex(path: string, factory: PortFactory): Promise<SerialDuplex> {
  const port = factory(portOptions(path));
  await new Promise<void>((resolve, reject) => {
    port.open((err) => (err ? reject(err) : resolve()));
  });
  const listeners = new Set<(d: Uint8Array) => void>();
  const closers: ((err?: Error) => void)[] = [];
  let closed = false;
  const fireClose = (err?: Error): void => {
    if (closed) return;
    closed = true;
    for (const c of closers) c(err);
  };
  port.on('data', (b: Buffer) => {
    const d = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (const l of listeners) l(d);
  });
  port.on('close', (e?: Error) => fireClose(e));
  port.on('error', (e?: Error) => fireClose(e));
  return {
    path,
    write(data: Uint8Array): void {
      if (!closed) port.write(Buffer.from(data));
    },
    onData(cb: (data: Uint8Array) => void): Disposable {
      listeners.add(cb);
      return { dispose: () => void listeners.delete(cb) };
    },
    setBaud(baud: number): Promise<void> {
      return new Promise((resolve, reject) => {
        port.update({ baudRate: baud }, (err) => (err ? reject(err) : resolve()));
      });
    },
    setModem(lines: { rts: boolean; dtr: boolean }): Promise<void> {
      // Both lines in one call, always. Never `set({ dtr })` on its own.
      return new Promise((resolve, reject) => {
        port.set({ rts: lines.rts, dtr: lines.dtr }, (err) => (err ? reject(err) : resolve()));
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        if (!port.isOpen) {
          fireClose();
          resolve();
          return;
        }
        port.close(() => {
          fireClose();
          resolve();
        });
      });
    },
    onClose(cb: (err?: Error) => void): void {
      closers.push(cb);
    },
  };
}

export interface PortInfo {
  readonly path: string;
  readonly vendorId?: string;
  readonly productId?: string;
}

/** `auto`: the first port with the CH340 vendor id, as its macOS call-out (`cu.`) device. */
export function pickPort(want: string, ports: readonly PortInfo[]): string | undefined {
  if (want !== 'auto') return want;
  const ch340 = ports.find((p) => p.vendorId?.toLowerCase() === '1a86');
  if (!ch340) return undefined;
  return ch340.path.replace(/^\/dev\/tty\./, '/dev/cu.');
}

/** The real factory, loaded lazily so tests never load the native binding. */
export async function nodeSerial(): Promise<{
  factory: PortFactory;
  list: () => Promise<PortInfo[]>;
}> {
  const { SerialPort } = await import('serialport');
  return {
    factory: (opts) => new SerialPort(opts) as unknown as PortLike,
    list: async () => (await SerialPort.list()) as PortInfo[],
  };
}
