// Daemon HTTP API (spec 5.3 and docs/editor-spec.md section 2). Bound to 127.0.0.1 only, bearer
// token (or `?token=`) on every /api/ request, foreign Origins and foreign Hosts refused. Also
// serves the built editor (apps/editor/dist) and the Server-Sent Events stream.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface HandlerRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  /** The `Origin` header: browsers send it on POST and PUT, scripts and curl do not. */
  readonly origin: string | undefined;
}

export type JsonResult = { status: number; json: unknown };
export type BinaryResult = {
  status: number;
  body: Uint8Array;
  contentType: string;
  headers?: Readonly<Record<string, string>>;
};
export type HandlerResult = JsonResult | BinaryResult;
export type Handler = (req: HandlerRequest) => Promise<HandlerResult | undefined>;

/** The SSE feed: `subscribe` registers a client and returns what to send first and a cleanup. */
export interface EventFeed {
  subscribe(send: (event: string, data: unknown) => void): {
    readonly initial: readonly (readonly [event: string, data: unknown])[];
    dispose(): void;
  };
}

export interface ApiOptions {
  readonly events?: EventFeed;
  /** Directory with the built editor. Default: `apps/editor/dist` of this repository. */
  readonly editorDir?: string;
  /** Extra allowed Origins (dev server). Default: `STREAMY_ALLOW_ORIGIN`, comma separated. */
  readonly allowOrigins?: readonly string[];
  readonly heartbeatMs?: number;
}

export interface ApiServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

/** `<repo>/apps/editor/dist`, resolved from this file (packages/core/src/api.ts). */
export function defaultEditorDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..', '..', 'apps', 'editor', 'dist');
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > 4 * 1024 * 1024) throw new Error('body too large');
    chunks.push(c);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  return text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
}

/** Largest raw upload (`POST /api/v1/upload`), docs/glass-spec.md 3. */
export const UPLOAD_LIMIT = 12 * 1024 * 1024;
/** Routes whose body is raw bytes rather than JSON. */
const RAW_ROUTES = new Set(['/api/v1/upload']);

class TooLarge extends Error {}

/** The body as bytes; throws `TooLarge` past `limit` (the rest is drained, not buffered). */
async function readRaw(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  for await (const c of req as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > limit) over = true;
    if (!over) chunks.push(c);
  }
  if (over) throw new TooLarge();
  return new Uint8Array(Buffer.concat(chunks));
}

function send(res: ServerResponse, status: number, json: unknown): void {
  const body = JSON.stringify(json, (_k, v: unknown) =>
    v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v,
  );
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const NO_EDITOR =
  'streamyd: the editor is not built.\nRun: pnpm --filter @streamy/editor build\nThen reload this page. The API is at /api/v1/status.\n';

const escapeAttr = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Insert the token meta tag as the first child of `<head>`. */
export function injectToken(html: string, token: string): string {
  const tag = `<meta name="streamy-token" content="${escapeAttr(token)}">`;
  const m = /<head(\s[^>]*)?>/i.exec(html);
  if (m) return `${html.slice(0, m.index + m[0].length)}${tag}${html.slice(m.index + m[0].length)}`;
  return `${tag}${html}`;
}

function serveStatic(res: ServerResponse, dir: string, pathname: string, token: string): void {
  const index = join(dir, 'index.html');
  if (!existsSync(index)) {
    sendText(res, 200, NO_EDITOR);
    return;
  }
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, 'bad path\n');
    return;
  }
  const root = resolve(dir);
  const file = resolve(root, `.${rel}`);
  const hasExt = extname(rel) !== '';
  if (rel === '/' || rel === '/index.html' || !hasExt) {
    const html = injectToken(readFileSync(index, 'utf8'), token);
    res.writeHead(200, {
      'content-type': TYPES['.html'] ?? 'text/html',
      'cache-control': 'no-store',
    });
    res.end(html);
    return;
  }
  if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
    sendText(res, 404, 'not found\n');
    return;
  }
  const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'cache-control': rel.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });
  res.end(readFileSync(file));
}

function serveEvents(
  req: IncomingMessage,
  res: ServerResponse,
  feed: EventFeed,
  heartbeatMs: number,
): void {
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let open = true;
  const write = (chunk: string): void => {
    if (open && !res.writableEnded && !res.destroyed) res.write(chunk);
  };
  const emit = (event: string, data: unknown): void =>
    write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  write(': streamy events\n\n');
  const sub = feed.subscribe(emit);
  for (const [event, data] of sub.initial) emit(event, data);
  const beat = setInterval(() => write(': ping\n\n'), heartbeatMs);
  const cleanup = (): void => {
    if (!open) return;
    open = false;
    clearInterval(beat);
    sub.dispose();
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}

export function startApi(
  port: number,
  token: string,
  handler: Handler,
  opts: ApiOptions = {},
): Promise<ApiServer> {
  const editorDir = opts.editorDir ?? process.env['STREAMY_EDITOR_DIST'] ?? defaultEditorDir();
  const extraOrigins = new Set(
    opts.allowOrigins ??
      (process.env['STREAMY_ALLOW_ORIGIN'] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
  );
  return new Promise((resolveStart, reject) => {
    let bound = port;
    const server: Server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${bound}`);
        const host = req.headers.host;
        // DNS rebinding: the page that carries the token must only be readable by its own host.
        if (host !== undefined && host !== `127.0.0.1:${bound}` && host !== `localhost:${bound}`) {
          if (!extraOrigins.has(`http://${host}`)) {
            send(res, 403, { error: 'host not allowed' });
            return;
          }
        }
        const origin = req.headers.origin;
        if (
          origin !== undefined &&
          origin !== `http://127.0.0.1:${bound}` &&
          origin !== `http://localhost:${bound}` &&
          !extraOrigins.has(origin)
        ) {
          send(res, 403, { error: 'origin not allowed' });
          return;
        }
        const method = req.method ?? 'GET';
        if (!url.pathname.startsWith('/api/')) {
          if (method !== 'GET' && method !== 'HEAD') {
            sendText(res, 405, 'method not allowed\n');
            return;
          }
          serveStatic(res, editorDir, url.pathname, token);
          return;
        }
        const auth = req.headers.authorization ?? '';
        if (auth !== `Bearer ${token}` && url.searchParams.get('token') !== token) {
          send(res, 401, { error: 'missing or bad token' });
          return;
        }
        try {
          if (method === 'GET' && url.pathname === '/api/v1/events' && opts.events) {
            serveEvents(req, res, opts.events, opts.heartbeatMs ?? 15_000);
            return;
          }
          const raw = method === 'POST' && RAW_ROUTES.has(url.pathname);
          const body =
            method === 'POST' || method === 'PUT'
              ? raw
                ? await readRaw(req, UPLOAD_LIMIT)
                : await readBody(req)
              : undefined;
          const r = await handler({
            method,
            path: url.pathname,
            query: url.searchParams,
            body,
            origin,
          });
          if (!r) send(res, 404, { error: 'not found' });
          else if ('json' in r) send(res, r.status, r.json);
          else {
            res.writeHead(r.status, {
              'content-type': r.contentType,
              'content-length': String(r.body.length),
              'cache-control': 'no-store',
              ...(r.headers ?? {}),
            });
            res.end(Buffer.from(r.body));
          }
        } catch (e) {
          if (e instanceof TooLarge) {
            send(res, 413, { error: `body is over ${UPLOAD_LIMIT} bytes` });
          } else if (e instanceof SyntaxError) send(res, 400, { error: 'body is not valid JSON' });
          else send(res, 500, { error: e instanceof Error ? e.message : String(e) });
        }
      })();
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      bound = (server.address() as AddressInfo).port;
      resolveStart({
        url: `http://127.0.0.1:${bound}`,
        port: bound,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}
