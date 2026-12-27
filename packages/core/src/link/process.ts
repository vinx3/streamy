// Link process entry. Owns the serial port, the ARQ reducer, its timers and the keepalive, so
// nothing the plugins do on the daemon's event loop can delay a PING (spec 4.3).
//
// It runs as a child process (fork with IPC), not a worker thread: the serialport 13 native
// binding is not worker-safe here (its Poller calls N-API without the isolate lock and aborts the
// process on the first received byte). Spec 4.3 names this fallback; the message contract is
// unchanged.
import { SerialLink } from './endpoint-link.js';
import { nodeSerial } from './serial.js';
import type { FromWorker, ToWorker, WorkerData } from './wire.js';

async function main(): Promise<void> {
  const send = process.send?.bind(process);
  if (!send) throw new Error('the link process must be started with an IPC channel');
  const post = (m: FromWorker): void => {
    if (process.connected) send(m);
  };
  const { opts } = JSON.parse(process.env['STREAMY_LINK_OPTS'] ?? '{}') as WorkerData;
  const deps = await nodeSerial();
  const link = new SerialLink(opts, deps, {
    up: (u) => post({ type: 'up', ...u }),
    down: (reason) => post({ type: 'down', reason }),
    message: (data) => post({ type: 'message', data }),
    delivered: (id, bytes) => post({ type: 'delivered', id, bytes }),
    drained: (channel) => post({ type: 'drained', channel }),
    text: (line) => post({ type: 'text', line }),
    deviceLog: (level, tag, text) => post({ type: 'deviceLog', level, tag, text }),
    badBaud: (baud) => post({ type: 'badBaud', baud }),
    portState: (open, path, error) =>
      post({
        type: 'port',
        open,
        ...(path !== undefined ? { path } : {}),
        ...(error !== undefined ? { error } : {}),
      }),
  });
  const stats = setInterval(() => post({ type: 'stats', stats: link.stats() }), 500);
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    clearInterval(stats);
    void link.close().then(() => {
      post({ type: 'stats', stats: link.stats() });
      post({ type: 'closed' });
      setTimeout(() => process.exit(0), 20);
    });
  };
  process.on('message', (m: ToWorker) => {
    switch (m.type) {
      case 'send':
        void link.send(m.id, m.channel, m.data, m.xfer).then((ok) => {
          post({ type: 'sendResult', id: m.id, ok });
        });
        return;
      case 'beat':
        link.beat();
        return;
      case 'close':
        shutdown();
        return;
    }
  });
  // The daemon died (even with kill -9): release the port so the next daemon can open it.
  process.on('disconnect', shutdown);
  process.on('SIGINT', () => undefined); // the daemon decides when the link closes
  process.on('SIGTERM', shutdown);
  link.start();
}

main().catch((e: unknown) => {
  process.send?.({ type: 'fatal', error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
