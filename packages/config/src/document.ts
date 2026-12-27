/** YAML document handling: parse + validate with line numbers, and op application. */
import type { Json } from '@streamy/types';
import { LineCounter, isMap, isNode, isSeq, parseDocument, type Document, type Node } from 'yaml';
import { ConfigSchema, type Config } from './schema.js';

export interface ConfigIssue {
  readonly path: string;
  readonly message: string;
  readonly line?: number;
}
export type ConfigPath = readonly (string | number)[];
export type ConfigOp =
  | { readonly op: 'set'; readonly path: ConfigPath; readonly value: Json }
  | { readonly op: 'remove'; readonly path: ConfigPath }
  | {
      readonly op: 'insert';
      readonly path: ConfigPath;
      readonly index: number;
      readonly value: Json;
    }
  | { readonly op: 'move'; readonly from: ConfigPath; readonly to: ConfigPath };

export interface ParsedConfig {
  readonly config?: Config;
  readonly errors: readonly ConfigIssue[];
  readonly doc: Document;
}

export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `[${p}]`;
    else out += out === '' ? String(p) : `.${String(p)}`;
  }
  return out === '' ? '(root)' : out;
}

/** Parse YAML text, validate against the schema; issues carry the 1-based source line. */
export function parseConfigText(text: string): ParsedConfig {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, keepSourceTokens: false });
  const errors: ConfigIssue[] = doc.errors.map((e) => ({
    path: '(syntax)',
    message: e.message.split('\n')[0] ?? e.message,
    line: e.linePos?.[0]?.line,
  }));
  if (errors.length > 0) return { errors, doc };
  const lineOf = (path: readonly PropertyKey[]): number | undefined => {
    for (let n = path.length; n >= 0; n--) {
      const node = doc.getIn(path.slice(0, n) as (string | number)[], true);
      if (isNode(node) && node.range) return lc.linePos(node.range[0]).line;
    }
    return undefined;
  };
  const value: unknown = doc.toJS();
  const r = ConfigSchema.safeParse(value);
  if (r.success) return { config: r.data, errors: [], doc };
  return {
    errors: r.error.issues.map((i) => ({
      path: formatPath(i.path),
      message: i.message,
      line: lineOf(i.path),
    })),
    doc,
  };
}

export class ConfigOpError extends Error {}

function parentOf(doc: Document, path: ConfigPath): { parent: Node; key: string | number } {
  if (path.length === 0) throw new ConfigOpError('Empty path');
  const key = path[path.length - 1] as string | number;
  const parent = path.length === 1 ? doc.contents : doc.getIn(path.slice(0, -1), true);
  if (!isNode(parent) || !(isMap(parent) || isSeq(parent))) {
    throw new ConfigOpError(`No collection at ${formatPath(path.slice(0, -1))}`);
  }
  return { parent, key };
}

/** Apply ops in order to the YAML document, keeping comments and key order. */
export function applyOps(doc: Document, ops: readonly ConfigOp[]): void {
  for (const op of ops) {
    switch (op.op) {
      case 'set': {
        if (op.path.length === 0) throw new ConfigOpError('Cannot replace the document root');
        doc.setIn(op.path, isScalarJson(op.value) ? op.value : doc.createNode(op.value));
        break;
      }
      case 'remove': {
        const { parent, key } = parentOf(doc, op.path);
        if (isSeq(parent) && (typeof key !== 'number' || key < 0 || key >= parent.items.length)) {
          throw new ConfigOpError(`No item ${String(key)} at ${formatPath(op.path.slice(0, -1))}`);
        }
        if (!doc.deleteIn(op.path)) throw new ConfigOpError(`Nothing at ${formatPath(op.path)}`);
        break;
      }
      case 'insert': {
        const seq = doc.getIn(op.path, true);
        if (!isSeq(seq)) throw new ConfigOpError(`${formatPath(op.path)} is not a list`);
        if (op.index < 0 || op.index > seq.items.length) {
          throw new ConfigOpError(`Index ${op.index} out of range at ${formatPath(op.path)}`);
        }
        seq.items.splice(op.index, 0, doc.createNode(op.value));
        break;
      }
      case 'move': {
        const node = doc.getIn(op.from, true);
        if (!isNode(node)) throw new ConfigOpError(`Nothing at ${formatPath(op.from)}`);
        const { parent: dst, key: dkey } = parentOf(doc, op.to);
        if (isSeq(dst) && typeof dkey !== 'number') {
          throw new ConfigOpError(`Target ${formatPath(op.to)} needs a list index`);
        }
        doc.deleteIn(op.from);
        if (isSeq(dst)) {
          const at = Math.min(Math.max(dkey as number, 0), dst.items.length);
          dst.items.splice(at, 0, node);
        } else {
          doc.setIn(op.to, node);
        }
        break;
      }
    }
  }
}

const isScalarJson = (v: Json): v is string | number | boolean | null =>
  v === null || typeof v !== 'object';
