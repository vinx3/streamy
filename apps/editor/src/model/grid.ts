// Grid geometry of the 480 x 480 glass (architecture doc 6.1). The overlay, hit-testing and drop
// targets all come from here so they line up with the server-rendered picture.

export const SCREEN = 480;
export const STRIP = 28;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface CellGeom {
  readonly col: number;
  readonly row: number;
  /** The whole cell, gutters included. */
  readonly cell: Rect;
  /** The visible key body: the cell inset by `ins`. */
  readonly body: Rect;
}

export interface GridGeom {
  readonly cols: number;
  readonly rows: number;
  readonly top: number;
  readonly height: number;
  readonly colX: readonly number[];
  readonly colW: readonly number[];
  readonly rowY: readonly number[];
  readonly rowH: readonly number[];
  readonly ins: number;
  readonly radius: number;
}

/** Sizes along one axis: `floor(total / n)`, the first `total mod n` get one extra pixel. */
export function splitAxis(total: number, n: number): number[] {
  const base = Math.floor(total / n);
  const extra = total % n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

function offsets(sizes: readonly number[], start: number): number[] {
  const out: number[] = [];
  let at = start;
  for (const s of sizes) {
    out.push(at);
    at += s;
  }
  return out;
}

export function insetFor(cols: number, rows: number): { ins: number; radius: number } {
  const m = Math.max(cols, rows);
  if (m <= 3) return { ins: 5, radius: 28 };
  if (m === 4) return { ins: 4, radius: 22 };
  return { ins: 3, radius: 18 };
}

export function gridGeom(cols: number, rows: number, strip = true): GridGeom {
  const top = strip ? STRIP : 0;
  const height = SCREEN - top;
  const colW = splitAxis(SCREEN, cols);
  const rowH = splitAxis(height, rows);
  return {
    cols,
    rows,
    top,
    height,
    colW,
    rowH,
    colX: offsets(colW, 0),
    rowY: offsets(rowH, top),
    ...insetFor(cols, rows),
  };
}

/** The union of the spanned cells, and its body. Spans are clamped to the grid. */
export function cellRect(
  g: GridGeom,
  col: number,
  row: number,
  span: readonly [number, number] = [1, 1],
): CellGeom {
  const c1 = Math.min(g.cols, col + Math.max(1, span[0]));
  const r1 = Math.min(g.rows, row + Math.max(1, span[1]));
  const x = g.colX[col] ?? 0;
  const y = g.rowY[row] ?? g.top;
  const w = (g.colX[c1 - 1] ?? 0) + (g.colW[c1 - 1] ?? 0) - x;
  const h = (g.rowY[r1 - 1] ?? 0) + (g.rowH[r1 - 1] ?? 0) - y;
  const cell = { x, y, w, h };
  const body = { x: x + g.ins, y: y + g.ins, w: w - 2 * g.ins, h: h - 2 * g.ins };
  return { col, row, cell, body };
}

export function allCells(g: GridGeom): CellGeom[] {
  const out: CellGeom[] = [];
  for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) out.push(cellRect(g, c, r));
  return out;
}

/** The cell under a point in screen pixels (0..480), or undefined over the strip or outside. */
export function hitCell(
  g: GridGeom,
  x: number,
  y: number,
): { col: number; row: number } | undefined {
  if (x < 0 || x >= SCREEN || y < g.top || y >= SCREEN) return undefined;
  const col = lastIndexAtOrBefore(g.colX, x);
  const row = lastIndexAtOrBefore(g.rowY, y);
  return { col, row };
}

function lastIndexAtOrBefore(starts: readonly number[], v: number): number {
  let i = 0;
  while (i + 1 < starts.length && (starts[i + 1] ?? Infinity) <= v) i++;
  return i;
}

export interface Placed {
  readonly at: readonly [number, number];
  readonly span?: readonly [number, number];
}

/** Index of the key covering a cell (spans included), or -1. */
export function keyIndexAt(keys: readonly Placed[], col: number, row: number): number {
  return keys.findIndex((k) => {
    const [c, r] = k.at;
    const [sc, sr] = k.span ?? [1, 1];
    return col >= c && col < c + sc && row >= r && row < r + sr;
  });
}

/** First free single cell in reading order after `from` (wrapping), or undefined. */
export function nextFreeCell(
  keys: readonly Placed[],
  cols: number,
  rows: number,
  from: readonly [number, number] = [0, 0],
): [number, number] | undefined {
  const total = cols * rows;
  const start = from[1] * cols + from[0];
  for (let i = 1; i <= total; i++) {
    const n = (start + i) % total;
    const c = n % cols;
    const r = Math.floor(n / cols);
    if (keyIndexAt(keys, c, r) < 0) return [c, r];
  }
  return undefined;
}

/** True when every key fits inside a cols x rows grid. */
export function keysFit(keys: readonly Placed[], cols: number, rows: number): boolean {
  return keys.every((k) => {
    const [sc, sr] = k.span ?? [1, 1];
    return k.at[0] + sc <= cols && k.at[1] + sr <= rows;
  });
}

/** Move a selection by one cell, clamped to the grid. */
export function stepCell(
  at: readonly [number, number],
  dir: 'left' | 'right' | 'up' | 'down',
  cols: number,
  rows: number,
): [number, number] {
  const [c, r] = at;
  switch (dir) {
    case 'left':
      return [Math.max(0, c - 1), r];
    case 'right':
      return [Math.min(cols - 1, c + 1), r];
    case 'up':
      return [c, Math.max(0, r - 1)];
    case 'down':
      return [c, Math.min(rows - 1, r + 1)];
  }
}

/** True when `span` at `at` stays inside the grid and covers no key but `self`. */
export function canSpan(
  keys: readonly Placed[],
  self: number,
  at: readonly [number, number],
  span: readonly [number, number],
  cols: number,
  rows: number,
): boolean {
  if (span[0] < 1 || span[1] < 1) return false;
  if (at[0] + span[0] > cols || at[1] + span[1] > rows) return false;
  for (let r = at[1]; r < at[1] + span[1]; r++) {
    for (let c = at[0]; c < at[0] + span[0]; c++) {
      const k = keyIndexAt(keys, c, r);
      if (k >= 0 && k !== self) return false;
    }
  }
  return true;
}

/** The span a resize drag asks for: from the key's origin to the cell under the pointer. */
export function spanTo(
  at: readonly [number, number],
  cell: { col: number; row: number },
): [number, number] {
  return [Math.max(1, cell.col - at[0] + 1), Math.max(1, cell.row - at[1] + 1)];
}
