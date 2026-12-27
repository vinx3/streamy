import { describe, expect, it } from '@jest/globals';
import {
  allCells,
  cellRect,
  gridGeom,
  hitCell,
  keyIndexAt,
  keysFit,
  nextFreeCell,
  splitAxis,
  canSpan,
  spanTo,
  stepCell,
} from '../src/model/grid.js';

describe('grid geometry (architecture 6.1)', () => {
  it('splits an axis with the remainder on the first cells', () => {
    expect(splitAxis(480, 3)).toEqual([160, 160, 160]);
    expect(splitAxis(452, 3)).toEqual([151, 151, 150]);
    expect(splitAxis(452, 4)).toEqual([113, 113, 113, 113]);
    expect(splitAxis(480, 5)).toEqual([96, 96, 96, 96, 96]);
    expect(splitAxis(452, 5)).toEqual([91, 91, 90, 90, 90]);
  });

  it('matches the cell and body table for 3 x 3 with the strip', () => {
    const g = gridGeom(3, 3);
    expect(g.top).toBe(28);
    const a = cellRect(g, 0, 0);
    expect(a.cell).toEqual({ x: 0, y: 28, w: 160, h: 151 });
    expect(a.body).toEqual({ x: 5, y: 33, w: 150, h: 141 });
    const last = cellRect(g, 2, 2);
    expect(last.cell).toEqual({ x: 320, y: 330, w: 160, h: 150 });
    expect(last.body.h).toBe(140);
    expect(g.radius).toBe(28);
  });

  it('tiles the whole area with no gutters', () => {
    for (const [c, r, strip] of [
      [2, 2, true],
      [3, 3, true],
      [4, 3, true],
      [4, 4, false],
      [5, 5, true],
    ] as const) {
      const g = gridGeom(c, r, strip);
      const area = allCells(g).reduce((n, x) => n + x.cell.w * x.cell.h, 0);
      expect(area).toBe(480 * (strip ? 452 : 480));
    }
  });

  it('uses the inset and radius of each size class', () => {
    expect(gridGeom(4, 4).ins).toBe(4);
    expect(cellRect(gridGeom(4, 4), 0, 0).body).toEqual({ x: 4, y: 32, w: 112, h: 105 });
    expect(gridGeom(5, 5).radius).toBe(18);
    expect(cellRect(gridGeom(2, 2), 0, 0).body).toEqual({ x: 5, y: 33, w: 230, h: 216 });
  });

  it('unions spanned cells', () => {
    const g = gridGeom(3, 3);
    const s = cellRect(g, 0, 0, [3, 1]);
    expect(s.cell).toEqual({ x: 0, y: 28, w: 480, h: 151 });
    expect(s.body.w).toBe(470);
  });

  it('hit-tests points to cells, never the strip', () => {
    const g = gridGeom(3, 3);
    expect(hitCell(g, 10, 10)).toBeUndefined();
    expect(hitCell(g, 0, 28)).toEqual({ col: 0, row: 0 });
    expect(hitCell(g, 159, 178)).toEqual({ col: 0, row: 0 });
    expect(hitCell(g, 160, 179)).toEqual({ col: 1, row: 1 });
    expect(hitCell(g, 479, 479)).toEqual({ col: 2, row: 2 });
    expect(hitCell(g, 480, 300)).toBeUndefined();
    const noStrip = gridGeom(3, 3, false);
    expect(hitCell(noStrip, 10, 10)).toEqual({ col: 0, row: 0 });
  });

  it('agrees with cellRect: every cell centre hits its own cell', () => {
    for (const [c, r] of [
      [2, 3],
      [4, 4],
      [5, 5],
    ] as const) {
      const g = gridGeom(c, r);
      for (const cell of allCells(g)) {
        const x = cell.cell.x + cell.cell.w / 2;
        const y = cell.cell.y + cell.cell.h / 2;
        expect(hitCell(g, x, y)).toEqual({ col: cell.col, row: cell.row });
      }
    }
  });

  it('finds keys under cells, free cells and fit', () => {
    const keys = [{ at: [0, 0] as const, span: [2, 1] as const }, { at: [2, 0] as const }];
    expect(keyIndexAt(keys, 1, 0)).toBe(0);
    expect(keyIndexAt(keys, 2, 0)).toBe(1);
    expect(keyIndexAt(keys, 0, 1)).toBe(-1);
    expect(nextFreeCell(keys, 3, 3, [0, 0])).toEqual([0, 1]);
    expect(nextFreeCell([{ at: [0, 0] as const }], 1, 1)).toBeUndefined();
    expect(keysFit(keys, 3, 2)).toBe(true);
    expect(keysFit(keys, 2, 2)).toBe(false);
  });

  it('steps the selection and clamps at the edges', () => {
    expect(stepCell([0, 0], 'left', 3, 3)).toEqual([0, 0]);
    expect(stepCell([0, 0], 'right', 3, 3)).toEqual([1, 0]);
    expect(stepCell([2, 2], 'down', 3, 3)).toEqual([2, 2]);
    expect(stepCell([1, 1], 'up', 3, 3)).toEqual([1, 0]);
  });
});

describe('span resizing', () => {
  const keys = [{ at: [0, 0] as const }, { at: [2, 0] as const }, { at: [0, 2] as const }];

  it('allows spans inside the grid over free cells only', () => {
    expect(canSpan(keys, 0, [0, 0], [2, 1], 3, 3)).toBe(true);
    expect(canSpan(keys, 0, [0, 0], [3, 1], 3, 3)).toBe(false); // covers keys[1]
    expect(canSpan(keys, 0, [0, 0], [2, 2], 3, 3)).toBe(true);
    expect(canSpan(keys, 0, [0, 0], [1, 3], 3, 3)).toBe(false); // covers keys[2]
    expect(canSpan(keys, 1, [2, 0], [2, 1], 3, 3)).toBe(false); // leaves the grid
    expect(canSpan(keys, 0, [0, 0], [0, 1], 3, 3)).toBe(false);
  });

  it('turns the cell under the pointer into a span from the origin', () => {
    expect(spanTo([0, 0], { col: 1, row: 1 })).toEqual([2, 2]);
    expect(spanTo([1, 1], { col: 0, row: 0 })).toEqual([1, 1]);
    expect(spanTo([1, 0], { col: 2, row: 0 })).toEqual([2, 1]);
  });
});
