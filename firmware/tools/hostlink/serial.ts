// ByteDuplex over a real serial port (node-serialport). The port is opened without touching the
// modem lines; the link reducer then clears DTR and RTS together in one `set` call, which the
// darwin binding issues as a single TIOCMSET (spec 1.2, bringup.md 7).
import { SerialPort } from 'serialport';

import type { ByteDuplex } from '../../../packages/protocol/src/index.js';

export interface OpenSerial {
  readonly duplex: ByteDuplex;
  readonly port: SerialPort;
  /** Extra listener on raw received bytes (after the duplex callbacks). */
  tap(cb: (data: Uint8Array) => void): void;
}

export async function openSerial(path: string): Promise<OpenSerial> {
  const port = new SerialPort({
    path,
    baudRate: 115200,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    rtscts: false,
    hupcl: false,
    lock: true,
    autoOpen: false,
  });
  await new Promise<void>((resolve, reject) => {
    port.open((err) => (err ? reject(err) : resolve()));
  });
  const listeners: ((d: Uint8Array) => void)[] = [];
  const taps: ((d: Uint8Array) => void)[] = [];
  port.on('data', (b: Buffer) => {
    const d = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (const l of listeners) l(d);
    for (const t of taps) t(d);
  });
  const duplex: ByteDuplex = {
    write(data: Uint8Array): void {
      port.write(Buffer.from(data));
    },
    onData(cb: (data: Uint8Array) => void) {
      listeners.push(cb);
      return {
        dispose: () => {
          const i = listeners.indexOf(cb);
          if (i >= 0) listeners.splice(i, 1);
        },
      };
    },
    setBaud(baud: number): Promise<void> {
      return new Promise((resolve, reject) => {
        port.update({ baudRate: baud }, (err) => (err ? reject(err) : resolve()));
      });
    },
    setModem(lines: { rts: boolean; dtr: boolean }): Promise<void> {
      // One call with both lines: never DTR alone (GPIO0 is LCD R4 and a strapping pin).
      return new Promise((resolve, reject) => {
        port.set({ rts: lines.rts, dtr: lines.dtr }, (err) => (err ? reject(err) : resolve()));
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        if (!port.isOpen) {
          resolve();
          return;
        }
        port.close(() => resolve());
      });
    },
  };
  return { duplex, port, tap: (cb) => taps.push(cb) };
}
