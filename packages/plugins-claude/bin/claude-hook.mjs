#!/usr/bin/env node
// Claude Code hook entry point. Plain, dependency-free ESM (node: built-ins only, no tsx) so it
// starts fast: it runs on every tool call. It mirrors applyHook/runHook in ../src/hook.ts and
// MUST be kept in sync with it (test/hook-script.test.ts checks parity).
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const STATE_OF = {
  SessionStart: 'idle',
  UserPromptSubmit: 'working',
  PreToolUse: 'working',
  PostToolUse: 'working',
  Notification: 'waiting',
  Stop: 'done',
};

const safeId = (id) => id.replace(/[^A-Za-z0-9_-]/g, '_');
const strOf = (v) => (typeof v === 'string' && v !== '' ? v : undefined);

function applyHook(input, home) {
  if (typeof input !== 'object' || input === null) return;
  const sessionId = strOf(input['session_id']);
  const event = strOf(input['hook_event_name']);
  if (sessionId === undefined || event === undefined) return;
  const dir = join(home, 'claude');
  const sessions = join(dir, 'sessions');
  const file = join(sessions, `${safeId(sessionId)}.json`);
  if (event === 'SessionEnd') {
    rmSync(file, { force: true });
    return;
  }
  const state = Object.hasOwn(STATE_OF, event) ? STATE_OF[event] : undefined;
  if (state === undefined) return;
  let prev = {};
  try {
    prev = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // first event of the session
  }
  const rexBlock = strOf(process.env['REX_BLOCK']) ?? prev.rexBlock;
  const message = event === 'Notification' ? strOf(input['message']) : undefined;
  const next = {
    sessionId,
    cwd: strOf(input['cwd']) ?? prev.cwd ?? '',
    transcriptPath: strOf(input['transcript_path']) ?? prev.transcriptPath ?? '',
    ...(rexBlock !== undefined ? { rexBlock } : {}),
    state,
    ...(message !== undefined ? { message } : {}),
    updatedAt: Date.now(),
  };
  mkdirSync(sessions, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
}

function main() {
  const e = process.env['STREAMY_HOME'];
  const home = e && e.length > 0 ? resolve(e) : join(homedir(), '.config', 'streamy');
  try {
    let raw = '';
    try {
      raw = readFileSync(0, 'utf8');
    } catch {
      // empty or closed stdin: nothing to record
      return;
    }
    try {
      applyHook(JSON.parse(raw), home);
    } catch (err) {
      try {
        mkdirSync(join(home, 'claude'), { recursive: true });
        const when = new Date().toISOString();
        appendFileSync(
          join(home, 'claude', 'hook.log'),
          `${when} ${err instanceof Error ? err.message : String(err)}\n`,
        );
      } catch {
        // nothing left to try
      }
    }
  } catch {
    // a hook must never break Claude Code
  }
}

main();
process.exitCode = 0;
