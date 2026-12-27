// Superellipse-cornered rounded rectangle (spec 6.1: exponent 5).
import type { SKRSContext2D } from '@napi-rs/canvas';

/** Path points of a rounded rect whose corners follow |x|^n + |y|^n = r^n. */
export function bodyPoints(
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  exponent = 5,
): [number, number][] {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  const pts: [number, number][] = [];
  const steps = 20;
  const corners: [number, number, number][] = [
    [x + w - r, y + r, -Math.PI / 2], // top-right
    [x + w - r, y + h - r, 0], // bottom-right
    [x + r, y + h - r, Math.PI / 2], // bottom-left
    [x + r, y + r, Math.PI], // top-left
  ];
  for (const [cx, cy, a0] of corners) {
    for (let i = 0; i <= steps; i++) {
      const a = a0 + ((Math.PI / 2) * i) / steps;
      const c = Math.cos(a);
      const s = Math.sin(a);
      pts.push([
        cx + r * Math.sign(c) * Math.abs(c) ** (2 / exponent),
        cy + r * Math.sign(s) * Math.abs(s) ** (2 / exponent),
      ]);
    }
  }
  return pts;
}

export function traceBody(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  exponent = 5,
): void {
  const pts = bodyPoints(x, y, w, h, radius, exponent);
  ctx.beginPath();
  pts.forEach(([px, py], i) => (i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
  ctx.closePath();
}

export function traceRound(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
