import { useEffect } from 'react';
import { stepCell } from '../model/grid.js';
import { deleteKey, duplicateKey } from '../model/ops.js';
import { focusOf } from './context.js';
import type { EditorStore } from './store.js';

const ARROWS: Readonly<Record<string, 'left' | 'right' | 'up' | 'down'>> = {
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};

function typingIn(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/** Spec 3.2 keyboard: arrows, Delete, Cmd-Z / Shift-Cmd-Z, Cmd-D, Escape. */
export function handleShortcut(store: EditorStore, e: KeyboardEvent): boolean {
  const s = store.getState();
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'z') {
    if (typingIn(e.target)) return false;
    if (e.shiftKey) s.redo();
    else s.undo();
    return true;
  }
  if (mod && e.key.toLowerCase() === 'y') {
    if (typingIn(e.target)) return false;
    s.redo();
    return true;
  }
  if (typingIn(e.target) || s.mode !== 'edit') return false;
  const f = focusOf(s);
  if (!f || !s.doc) return false;
  if (mod && e.key.toLowerCase() === 'd') {
    if (f.ki < 0) return true;
    const cmd = duplicateKey(s.doc, f.ref, f.ki);
    if (!cmd) {
      s.toast('info', 'No free cell on this page');
      return true;
    }
    const added = cmd.ops[0];
    if (s.run(cmd) && added?.op === 'insert') {
      const at = (added.value as { at?: [number, number] }).at;
      if (at) s.selectCell(at);
    }
    return true;
  }
  if (mod || e.altKey) return false;
  const dir = ARROWS[e.key];
  if (dir) {
    s.selectCell(f.cell ? stepCell(f.cell, dir, f.cols, f.rows) : [0, 0]);
    return true;
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (f.ki >= 0) s.run(deleteKey(s.doc, f.ref, f.ki));
    return true;
  }
  if (e.key === 'Escape' && f.cell) {
    s.selectCell(null);
    return true;
  }
  return false;
}

export function useShortcuts(store: EditorStore): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (handleShortcut(store, e)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store]);
}
