// Three suns under their own gravity, integrated live in 3D. Unequal masses and a random bound start: pairs
// capture each other, swap partners, fling the third out and pull it back, and never repeat.

export type Body = { m: number; p: number[]; v: number[] };

const MASS = [1.15, 1, 0.82];
const SOFT = 0.01; // softening, squared: keeps the closest passes finite
const SPEED = 0.34; // simulated time per second
/** Past this distance from the common centre a body has left the picture. */
export const LOST = 2.7;

const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const closest = (b: Body[]) => Math.min(dist(b[0].p, b[1].p), dist(b[0].p, b[2].p), dist(b[1].p, b[2].p));

function kick(b: Body[], h: number) {
  for (let i = 0; i < 3; i++)
    for (let j = i + 1; j < 3; j++) {
      const d = [0, 1, 2].map((k) => b[j].p[k] - b[i].p[k]);
      const f = h / (d[0] ** 2 + d[1] ** 2 + d[2] ** 2 + SOFT) ** 1.5;
      for (let k = 0; k < 3; k++) {
        b[i].v[k] += d[k] * f * b[j].m;
        b[j].v[k] -= d[k] * f * b[i].m;
      }
    }
}

/** Advance by `seconds` of real time, in leapfrog steps that shrink through close passes. */
export function advance(b: Body[], seconds: number) {
  let left = seconds * SPEED;
  while (left > 0) {
    const h = Math.min(left, 0.012, 0.02 * closest(b) ** 1.5 + 0.0006);
    kick(b, h / 2);
    for (const x of b) for (let k = 0; k < 3; k++) x.p[k] += x.v[k] * h;
    kick(b, h / 2);
    left -= h;
  }
}

function random(): Body[] {
  for (;;) {
    const any = (k: number) => [k, k, k * 0.3].map((s) => (Math.random() * 2 - 1) * s);
    const b = MASS.map((m) => ({ m, p: any(1.1), v: any(1) }));
    const M = MASS.reduce((s, m) => s + m, 0);
    for (const key of ['p', 'v'] as const)
      for (let k = 0; k < 3; k++) {
        const c = b.reduce((s, x) => s + x.m * x[key][k], 0) / M;
        for (const x of b) x[key][k] -= c;
      }
    if (closest(b) < 0.6) continue;
    let U = 0;
    for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) U += (b[i].m * b[j].m) / dist(b[i].p, b[j].p);
    const K = b.reduce((s, x) => s + 0.5 * x.m * (x.v[0] ** 2 + x.v[1] ** 2 + x.v[2] ** 2), 0);
    const k = Math.sqrt((0.4 * U) / K);
    for (const x of b) x.v = x.v.map((v) => v * k);
    return b;
  }
}

/** A system that will hold together for a good while: most fall apart early, so try some and keep the best. */
export function spawn(): Body[] {
  let best = random();
  let life = -1;
  for (let i = 0; i < 14 && life < 150; i++) {
    const b = random();
    const run: Body[] = structuredClone(b);
    let t = 0;
    while (t < 150 && run.every((x) => Math.hypot(...x.p) < LOST)) {
      advance(run, 0.25);
      t += 0.25;
    }
    if (t > life) {
      life = t;
      best = b;
    }
  }
  return best;
}

/** As seen looking down by `tilt` radians on the plane they mostly move in. Returns right, up, toward us. */
export function project([x, y, z]: number[], tilt: number): [number, number, number] {
  const [s, c] = [Math.sin(tilt), Math.cos(tilt)];
  return [x, z * c - y * s, y * c + z * s];
}
