/**
 * Slightly wobbly, hand-drawn SVG paths for note flows (boxes and arrows). Seeded, so a note looks the same every
 * time it is drawn.
 */

/** A small deterministic random generator (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedOf(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

const round = (value: number): number => Math.round(value * 10) / 10;

/** One hand-drawn stroke from (x1,y1) to (x2,y2): a gentle curve whose ends overshoot a little. */
function stroke(x1: number, y1: number, x2: number, y2: number, random: () => number, wobble: number): string {
  const jitter = (): number => (random() - 0.5) * wobble;
  const overshoot = 0.02 + random() * 0.03;
  const sx = x1 - (x2 - x1) * overshoot + jitter();
  const sy = y1 - (y2 - y1) * overshoot + jitter();
  const ex = x2 + (x2 - x1) * overshoot + jitter();
  const ey = y2 + (y2 - y1) * overshoot + jitter();
  const mx = (sx + ex) / 2 + jitter() * 1.5;
  const my = (sy + ey) / 2 + jitter() * 1.5;
  return `M${round(sx)} ${round(sy)} Q${round(mx)} ${round(my)} ${round(ex)} ${round(ey)}`;
}

/** A box outline, inset by 2 px so the wobble stays inside a w x h viewBox. */
export function roughRect(w: number, h: number, seed: number, wobble = 2.2): string {
  const random = seeded(seed);
  const [l, t, r, b] = [2, 2, w - 2, h - 2];
  return [stroke(l, t, r, t, random, wobble), stroke(r, t, r, b, random, wobble), stroke(r, b, l, b, random, wobble),
    stroke(l, b, l, t, random, wobble)].join(' ');
}

/** An arrow from (x1,y1) to (x2,y2): a slightly bowed shaft and a two-stroke head. */
export function roughArrow(x1: number, y1: number, x2: number, y2: number, seed: number, wobble = 1.6): string {
  const random = seeded(seed);
  const shaft = stroke(x1, y1, x2, y2, random, wobble);
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const size = Math.min(9, Math.hypot(x2 - x1, y2 - y1) * 0.4);
  const head = (side: number): string => {
    const a = angle + Math.PI + side * (0.45 + random() * 0.12);
    return `M${round(x2)} ${round(y2)} L${round(x2 + Math.cos(a) * size)} ${round(y2 + Math.sin(a) * size)}`;
  };
  return `${shaft} ${head(1)} ${head(-1)}`;
}
