// Grid geometry (spec 6.1).
import type { GridGeometry, Rect } from '../../render/src/model.js';

export const STRIP_H = 28;

function classOf(cols: number, rows: number): { ins: number; radius: number } {
  const m = Math.max(cols, rows);
  if (m <= 3) return { ins: 5, radius: 28 };
  if (m === 4) return { ins: 4, radius: 22 };
  return { ins: 3, radius: 18 };
}

/** 480 wide; the area is 480 x 452 below a 28 px strip, or 480 x 480 without it. */
export function gridGeometry(cols: number, rows: number, strip: boolean): GridGeometry {
  if (cols < 2 || cols > 5 || rows < 2 || rows > 5) throw new RangeError('cols and rows are 2..5');
  const stripH = strip ? STRIP_H : 0;
  const areaH = 480 - stripH;
  const colW = Array.from(
    { length: cols },
    (_, i) => Math.floor(480 / cols) + (i < 480 % cols ? 1 : 0),
  );
  const rowH = Array.from(
    { length: rows },
    (_, j) => Math.floor(areaH / rows) + (j < areaH % rows ? 1 : 0),
  );
  const sum = (a: readonly number[], n: number): number => a.slice(0, n).reduce((s, v) => s + v, 0);
  const { ins, radius } = classOf(cols, rows);
  return {
    cols,
    rows,
    strip,
    stripH,
    areaY: stripH,
    areaH,
    ins,
    radius,
    exponent: 5,
    cell(c, r, cs, rs): Rect {
      const x = sum(colW, c);
      const y = stripH + sum(rowH, r);
      return [x, y, sum(colW, c + cs) - x, stripH + sum(rowH, r + rs) - y];
    },
  };
}
