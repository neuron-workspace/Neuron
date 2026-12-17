import type { BoardObject } from './model';

export type RecognizedShape = 'rectangle' | 'ellipse' | 'diamond' | 'triangle';

export type Point2D = { x: number; y: number };

const SAMPLES = 64;
const MAX_SCORE = 0.11;

function polylineLength(pts: readonly Point2D[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return len;
}

function resample(pts: readonly Point2D[], count: number): Point2D[] {
  const total = polylineLength(pts);
  if (total <= 1e-9) return Array.from({ length: count }, () => ({ ...pts[0] }));
  const step = total / (count - 1);
  const out: Point2D[] = [{ ...pts[0] }];
  let acc = 0;
  let i = 1;
  let prev = pts[0];
  while (i < pts.length && out.length < count) {
    const cur = pts[i];
    const d = Math.hypot(cur.x - prev.x, cur.y - prev.y);
    if (acc + d >= step) {
      const t = (step - acc) / d;
      const np = { x: prev.x + t * (cur.x - prev.x), y: prev.y + t * (cur.y - prev.y) };
      out.push(np);
      prev = np;
      acc = 0;
    } else {
      acc += d;
      prev = cur;
      i++;
    }
  }
  while (out.length < count) out.push({ ...pts[pts.length - 1] });
  return out;
}

function rmsDistance(a: readonly Point2D[], b: readonly Point2D[]): number {
  let sumSq = 0;
  for (const p of a) {
    let best = Infinity;
    for (const q of b) {
      const dx = p.x - q.x, dy = p.y - q.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) best = d2;
    }
    sumSq += best;
  }
  return Math.sqrt(sumSq / a.length);
}

const TEMPLATES: { kind: RecognizedShape; points: Point2D[]; perimeter: number }[] = [
  {
    kind: 'rectangle',
    points: resample([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 0, y: 0 }], SAMPLES),
    perimeter: 4,
  },
  {
    kind: 'diamond',
    points: resample([{ x: 0.5, y: 0 }, { x: 1, y: 0.5 }, { x: 0.5, y: 1 }, { x: 0, y: 0.5 }, { x: 0.5, y: 0 }], SAMPLES),
    perimeter: 2 * Math.SQRT2,
  },
  {
    kind: 'triangle',
    points: resample([{ x: 0.5, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 0.5, y: 0 }], SAMPLES),
    perimeter: 1 + Math.hypot(0.5, 1) * 2,
  },
  {
    kind: 'ellipse',
    points: Array.from({ length: SAMPLES }, (_, i) => {
      const a = (i / SAMPLES) * Math.PI * 2;
      return { x: 0.5 + 0.5 * Math.cos(a), y: 0.5 + 0.5 * Math.sin(a) };
    }),
    perimeter: Math.PI,
  },
];

/** Recognize a closed hand-drawn shape from stroke points, or return null for squiggles/lines. */
export function recognizeShape(points: readonly Point2D[]): RecognizedShape | null {
  if (!Array.isArray(points) || points.length < 4) return null;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const width = maxX - minX, height = maxY - minY;
  if (width <= 1e-6 || height <= 1e-6) return null;
  if (Math.max(width / height, height / width) > 8) return null;

  const norm = points.map(p => ({ x: (p.x - minX) / width, y: (p.y - minY) / height }));
  const totalLen = polylineLength(norm);
  const endGap = Math.hypot(norm[norm.length - 1].x - norm[0].x, norm[norm.length - 1].y - norm[0].y);
  if (endGap > 0.45 || totalLen < 2.2 || totalLen > 6.5) return null;

  const sampled = resample(norm, SAMPLES);
  const loop = endGap > 1e-4 ? [...resample(norm, 32), norm[0]] : resample(norm, 32);
  let signedAngle = 0;
  let absAngle = 0;
  for (let i = 1; i < loop.length; i++) {
    const ax = loop[i - 1].x - 0.5, ay = loop[i - 1].y - 0.5;
    const bx = loop[i].x - 0.5, by = loop[i].y - 0.5;
    const delta = Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
    signedAngle += delta;
    absAngle += Math.abs(delta);
  }
  const winding = Math.abs(signedAngle) / (Math.PI * 2);
  if (winding < 0.7 || winding > 1.35 || absAngle / (Math.PI * 2) > 2.0) return null;

  let bestKind: RecognizedShape | null = null;
  let bestScore = Infinity;
  for (const tpl of TEMPLATES) {
    const ratio = totalLen / tpl.perimeter;
    if (ratio < 0.7 || ratio > 1.5) continue;
    const score = (rmsDistance(sampled, tpl.points) + rmsDistance(tpl.points, sampled)) / 2;
    if (score < bestScore) {
      bestScore = score;
      bestKind = tpl.kind;
    }
  }
  return bestScore <= MAX_SCORE ? bestKind : null;
}

/** Build a shape object matching the stroke bounds when recognized, or null to keep the stroke. */
export function recognizedShapeObject(id: string, points: readonly Point2D[]): BoardObject | null {
  const shape = recognizeShape(points);
  if (!shape) return null;
  const x = Math.min(...points.map(p => p.x));
  const y = Math.min(...points.map(p => p.y));
  const width = Math.max(1, Math.max(...points.map(p => p.x)) - x);
  const height = Math.max(1, Math.max(...points.map(p => p.y)) - y);
  return { id, type: 'shape', shape, x, y, width, height, text: '', fill: '#ffffff', stroke: '#333333' };
}
