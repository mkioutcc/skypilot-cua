import type { Point } from './contract.js';

/** Angles are clockwise in image space. Always include both endpoints, even
 * for an arc shorter than one sample. The caller validates the resulting path. */
export function ellipse(cx: number, cy: number, rx: number, ry: number, from = 0, to = 360): Point[] {
  const span = (to - from) * Math.PI / 180;
  // Bound chord error to half a pixel for the larger radius.
  const angle = Math.min(Math.PI / 32, 2 * Math.acos(1 - 0.5 / Math.max(rx, ry)));
  const count = Math.max(1, Math.ceil(Math.abs(span) / angle));
  return Array.from({length:count + 1}, (_, i) => {
    const a = from * Math.PI / 180 + span * i / count;
    return [Math.round(cx + rx * Math.cos(a)), Math.round(cy + ry * Math.sin(a))];
  });
}

/** Catmull–Rom interpolation passes through each requested knot. Wrap the
 * tangent across a closed seam, but never close a line on the agent's behalf. */
export function curve(points: Point[]): Point[] {
  if (points.length < 3) return points;
  const first = points[0]!, last = points.at(-1)!;
  const closed = first[0] === last[0] && first[1] === last[1];
  const limit = Math.floor(599 / (points.length - 1));
  const result: Point[] = [first];
  for (let i = 1; i < points.length; i++) {
    const b = points[i-1]!, c = points[i]!;
    const a = points[i-2] ?? (closed ? points.at(-2)! : first);
    const d = points[i+1] ?? (closed ? points[1]! : last);
    const samples = Math.min(limit, 16, Math.ceil(Math.hypot(c[0] - b[0], c[1] - b[1]) / 5));
    for (let j = 1; j < samples; j++) {
      const t = j / samples;
      const u = 1 - t;
      const coord = (k: 0 | 1) => Math.round(
        b[k] * (1 + 2*t) * u*u + c[k] * (1 + 2*u) * t*t +
        (c[k] - a[k]) * t*u*u / 2 - (d[k] - b[k]) * t*t*u / 2);
      result.push([coord(0), coord(1)]);
    }
    result.push(c);
  }
  return result;
}
