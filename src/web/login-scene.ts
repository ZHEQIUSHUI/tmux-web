// The scene above the login form, drawn live with WebGL: an old tree in a meadow, and three suns that are both
// a true three-body system and the scene's only sunlight. Nothing is downloaded but this code — the tree is
// grown here, and every leaf is lit by where the suns are and turns in the wind on its own. The light follows
// the local hour, and the tree and meadow follow the date.
//
// World units: the tree's foot is the origin, its height is 1, y is up and z comes toward the viewer.

import { advance, LOST, project, spawn, type Body } from './three-body';

type V3 = [number, number, number];

const seeded = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const norm = (x: number, y: number, z: number): V3 => {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
};

// ---------------- the day ----------------

// Key moments, blended in between: sky top / middle / horizon, sunlight and its strength, skylight, stars,
// where the three suns' common centre stands (-1 east … 1 west, 0 horizon … 1 top) and how large they blaze.
// By night they are the novel's 飞星: three small cold stars, high up.
type Key = [number, string, string, string, string, number, string, number, number, number, number];
const NIGHT = (h: number): Key => [h, '#03060f', '#0a1230', '#1b2547', '#a9c0ff', 0.5, '#3c4f86', 1, 0.05, 0.76, 0.34];
const DAY: Key[] = [
  NIGHT(0),
  NIGHT(4.3),
  [5.4, '#101b44', '#46457c', '#c77d78', '#ff9a78', 1.3, '#5a608f', 0.4, -0.85, 0.12, 0.62],
  [6.6, '#2f5490', '#a58ba6', '#ffbd84', '#ffa45c', 2.7, '#8089a8', 0, -0.72, 0.24, 0.95],
  [9, '#2f73b8', '#7db4dc', '#dcebee', '#ffe2b0', 3, '#8fb0d0', 0, -0.5, 0.62, 0.9],
  [12, '#1f66b4', '#66a8dc', '#cfe6f0', '#fff6e2', 3.4, '#9cc0e0', 0, 0.08, 0.8, 0.66],
  [15.5, '#2f6fb0', '#84b2d2', '#efe3c8', '#ffe6b4', 3.1, '#94acc6', 0, 0.52, 0.64, 0.9],
  [17.6, '#33487f', '#b7788a', '#ffac68', '#ff9448', 2.8, '#7f7c9c', 0, 0.72, 0.24, 1],
  [18.7, '#161d4a', '#563f77', '#d26a5c', '#ff7a4c', 1.5, '#555683', 0.35, 0.85, 0.1, 0.7],
  NIGHT(20),
  NIGHT(24),
];
const linear = (hex: string) => [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);

function dayAt(h: number) {
  let i = 0;
  while (i < DAY.length - 2 && DAY[i + 1][0] <= h) i++;
  const [a, b] = [DAY[i], DAY[i + 1]];
  let t = (h - a[0]) / (b[0] - a[0]);
  t = t * t * (3 - 2 * t);
  const n = (k: number) => (a[k] as number) + ((b[k] as number) - (a[k] as number)) * t;
  const c = (k: number) => {
    const y = linear(b[k] as string);
    return linear(a[k] as string).map((v, j) => v + (y[j] - v) * t);
  };
  return { top: c(1), mid: c(2), low: c(3), sun: c(4), power: n(5), amb: c(6), stars: n(7), x: n(8), y: n(9), size: n(10) };
}

// ---------------- the year ----------------

// Day of the year, then how much there is of: leaves on the tree, blossom among them, fresh spring green,
// autumn colour, litter on the ground, snow, dry grass, meadow flowers, things drifting down from the crown,
// cloud, fireflies by night. Northern, temperate; blended in between.
const YEAR = [
  [15, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0.7, 0],
  [48, 0, 0, 0, 1, 0, 0.5, 1, 0, 0, 0.5, 0],
  [66, 0.02, 1, 1, 0, 0, 0, 0.7, 0.1, 0, 0.3, 0],
  [80, 0.3, 0.95, 1, 0, 0, 0, 0.4, 0.5, 0.1, 0.3, 0],
  [92, 0.85, 0.93, 1, 0, 0.25, 0, 0.15, 0.9, 0.7, 0.2, 0],
  [106, 0.8, 0.5, 1, 0, 0.8, 0, 0, 1, 1, 0.2, 0],
  [122, 0.9, 0, 1, 0, 0, 0, 0, 1, 0.1, 0.2, 0],
  [160, 1, 0, 0.35, 0, 0, 0, 0, 0.5, 0.15, 0.35, 0.7],
  [196, 1, 0, 0, 0, 0, 0, 0, 0.25, 0.2, 0.45, 1],
  [250, 1, 0, 0, 0, 0, 0, 0.1, 0.15, 0.25, 0.2, 0.2],
  [288, 1, 0, 0, 0.4, 0.12, 0, 0.35, 0, 0.4, 0.1, 0],
  [314, 0.92, 0, 0, 0.95, 0.55, 0, 0.6, 0, 1, 0.1, 0],
  [334, 0.45, 0, 0, 1, 1, 0, 0.8, 0, 1, 0.25, 0],
  [348, 0.06, 0, 0, 1, 0.7, 0.2, 1, 0, 0.2, 0.5, 0],
  [356, 0.012, 0, 0, 1, 0.03, 0.85, 1, 0, 0, 0.65, 0],
];
function seasonAt(d: Date) {
  const n = Math.min(365, d.getMonth() * 30.44 + d.getDate());
  // Before the first key we are still between the last one and it.
  const i = (YEAR.filter((k) => k[0] <= n).length || YEAR.length) - 1;
  const [a, b] = [YEAR[i], YEAR[(i + 1) % YEAR.length]];
  const t = ((n - a[0] + 365) % 365) / ((b[0] - a[0] + 365) % 365);
  const [leaf, bloom, fresh, turn, litter, snow, dry, flowers, fall, cloud, flies] = a.slice(1).map((v, k) => v + (b[k + 1] - v) * t);
  // Half the daylight, in hours: the table of the day is stretched so its dawn and dusk fall on the season's.
  const halfDay = 6.1 + 1.1 * Math.cos(((n - 172) / 365) * 2 * Math.PI);
  return { leaf, bloom, fresh, turn, litter, snow, dry, flowers, fall, cloud, flies, halfDay };
}
type Season = ReturnType<typeof seasonAt>;

/** The light at this moment of this season; `fixed`: at this hour of the DAY table instead. */
function lightAt(d: Date, s: Season, fixed?: number) {
  const t = d.getHours() + d.getMinutes() / 60 - 12;
  const far = Math.abs(t);
  const m = far < s.halfDay ? (far * 6.1) / s.halfDay : 6.1 + ((far - s.halfDay) * 5.9) / (12 - s.halfDay);
  const day = dayAt(fixed ?? 12 + Math.sign(t) * m);
  // Snow clouds take the colour out of the sky.
  const pale = (c: number[], k: number) => {
    const g = c[0] * 0.25 + c[1] * 0.55 + c[2] * 0.2;
    return c.map((v, i) => v + (g * [1, 1.2, 1.3][i] - v) * k * s.snow);
  };
  return { ...day, top: pale(day.top, 0.6), mid: pale(day.mid, 0.6), low: pale(day.low, 0.4), amb: pale(day.amb, 0.7), power: day.power * (1 - 0.2 * s.snow) };
}

/** What to show instead of the real date (month, day) and hour (as in DAY); left out: the real one. */
export interface Moment {
  date?: [number, number];
  hour?: number;
}
function sceneAt(m: Moment) {
  const now = new Date();
  const season = seasonAt(m.date ? new Date(now.getFullYear(), m.date[0] - 1, m.date[1]) : now);
  return { season, day: lightAt(now, season, m.hour) };
}
/** `a` moved toward `b` by `k` (0–1), number by number. */
function toward<T extends object>(a: T, b: T, k: number): T {
  const mix = (x: any, y: any): any => (Array.isArray(x) ? x.map((v, i) => mix(v, y[i])) : x + (y - x) * k);
  return Object.fromEntries(Object.entries(a).map(([n, v]) => [n, mix(v, (b as any)[n])])) as T;
}

// ---------------- the tree ----------------

/** Limbs and leaves as vertex data. Limbs grow the way real ones do, each toward the open space nearest it. */
function growTree(leafCount: number) {
  const r = seeded(20261222);
  // The crown is a cluster of rounded masses; points scattered in them are the light the twigs compete for.
  const LOBES = [
    [0, 0.62, 0, 0.4, 0.26, 0.36],
    [-0.42, 0.47, 0.04, 0.25, 0.14, 0.24],
    [0.44, 0.5, -0.04, 0.25, 0.15, 0.24],
    [-0.12, 0.81, 0, 0.26, 0.17, 0.25],
    [0.2, 0.76, 0.06, 0.24, 0.16, 0.22],
    [-0.34, 0.66, -0.08, 0.21, 0.14, 0.2],
    [0.4, 0.67, 0.02, 0.17, 0.12, 0.18],
    [0.06, 0.52, 0.3, 0.27, 0.13, 0.17],
    [-0.02, 0.55, -0.3, 0.3, 0.17, 0.18],
  ];
  const goal: number[][] = [];
  for (let i = 0; i < 2300; i++) {
    const [x, y, z, a, b, c] = LOBES[i % 5 === 0 ? 0 : (r() * LOBES.length) | 0];
    const d = norm(r() - 0.5, r() - 0.5, r() - 0.5);
    const k = Math.cbrt(0.15 + 0.85 * r());
    goal.push([x + d[0] * a * k, y + d[1] * b * k, z + d[2] * c * k, 0, 9]);
  }
  const FORK = 9; // steps up the bare trunk before the first limbs
  const P: V3[] = [];
  const parent: number[] = [];
  const add = (p: V3, from: number) => {
    P.push(p);
    parent.push(from);
    const n = P.length - 1;
    for (let i = goal.length - 1; i >= 0; i--) {
      const g = goal[i];
      const [x, y, z] = [g[0] - p[0], g[1] - p[1], g[2] - p[2]];
      const d = x * x + y * y + z * z;
      if (d < 0.034 ** 2) {
        goal[i] = goal[goal.length - 1];
        goal.pop();
      } else if (d < g[4]) {
        g[4] = d;
        g[3] = n;
      }
    }
  };
  for (let i = 0; i <= FORK; i++) add([Math.sin(i * 0.34 + 0.2) * 0.014, i * 0.019, Math.sin(i * 0.5) * 0.01], i - 1);
  for (let round = 0; round < 110 && goal.length > 20; round++) {
    const pull = new Map<number, V3>();
    for (const g of goal) {
      const p = P[g[3]];
      const s = pull.get(g[3]) ?? [0, 0, 0];
      for (let k = 0; k < 3; k++) s[k] += (g[k] - p[k]) / Math.sqrt(g[4]);
      pull.set(g[3], s);
    }
    for (const [n, s] of pull) {
      const u = norm(...s);
      const d = norm(u[0] + (r() - 0.5) * 0.7, u[1] + 0.08 + (r() - 0.5) * 0.7, u[2] + (r() - 0.5) * 0.7);
      add([P[n][0] + d[0] * 0.018, P[n][1] + d[1] * 0.018, P[n][2] + d[2] * 0.018], n);
    }
  }
  // Thickness by da Vinci's rule: a limb carries the combined section of everything it feeds.
  const N = P.length;
  const thick = new Float64Array(N);
  const main = new Int32Array(N).fill(-1);
  const POW = 2.05;
  for (let i = N - 1; i >= 0; i--) {
    thick[i] = thick[i] ? thick[i] ** (1 / POW) : 0.0014;
    const p = parent[i];
    if (p < 0) continue;
    thick[p] += thick[i] ** POW;
    if (main[p] < 0 || thick[i] > thick[main[p]]) main[p] = i;
  }
  for (let pass = 0; pass < 2; pass++)
    for (let i = FORK + 1; i < N; i++) {
      const m = main[i];
      if (m > 0) for (let k = 0; k < 3; k++) P[i][k] = P[i][k] * 0.5 + (P[parent[i]][k] + P[m][k]) * 0.25;
    }
  for (let i = 0; i < N; i++) thick[i] *= 1 + 0.9 * Math.exp(-P[i][1] / 0.03);

  // Leaves on the thin twigs.
  const twigs: number[] = [];
  for (let i = FORK + 1; i < N; i++) if (thick[i] < 0.0042) twigs.push(i);
  const leaves: { p: V3; axis: V3; n: V3; size: number; fall: number }[] = [];
  for (let i = 0; i < leafCount; i++) {
    const t = P[twigs[(r() * twigs.length) | 0]];
    const o = norm(r() - 0.5, r() - 0.5, r() - 0.5);
    const far = 0.006 + r() * 0.034;
    const p: V3 = [t[0] + o[0] * far, t[1] + o[1] * far, t[2] + o[2] * far];
    const out = norm(p[0], (p[1] - 0.55) * 1.3, p[2]);
    leaves.push({
      p,
      axis: norm(out[0] * 0.5 + o[0], o[1] * 0.8 - 0.35, out[2] * 0.5 + o[2]),
      n: norm(out[0] * 0.8 + (r() - 0.5) * 1.3, out[1] * 0.8 + 0.45 + (r() - 0.5) * 1.3, out[2] * 0.8 + 0.3 + (r() - 0.5) * 1.3),
      size: 0.014 + r() * 0.011,
      fall: i < 60 ? 1 : 0,
    });
  }

  // The finest twigs, which only show once the leaves are down.
  const wood = N;
  const girth = Array.from(thick);
  const rt = seeded(9);
  for (const t of twigs) {
    if (rt() < 0.35) continue;
    const q = P[t];
    let d = norm(q[0] - P[parent[t]][0] + (rt() - 0.5) * 0.03, q[1] - P[parent[t]][1] + (rt() - 0.4) * 0.03, q[2] - P[parent[t]][2] + (rt() - 0.5) * 0.03);
    let from = t;
    const len = 2 + ((rt() * 3) | 0);
    for (let k = 0; k < len; k++) {
      const a = P[from];
      P.push([a[0] + d[0] * 0.013, a[1] + d[1] * 0.013, a[2] + d[2] * 0.013]);
      parent.push(from);
      girth.push(0.0009 - 0.00015 * k);
      from = P.length - 1;
      d = norm(d[0] + (rt() - 0.5) * 0.7, d[1] + 0.12 + (rt() - 0.5) * 0.6, d[2] + (rt() - 0.5) * 0.7);
    }
  }

  // How much foliage lies between a point and the open air, along each of the six axes; the shader blends
  // these by the direction of each sun, which gives the crown real depth and shade as the suns move.
  const G = 32;
  const cell = 1.6 / G;
  const at = (x: number, y: number, z: number) => {
    const i = Math.floor((x + 0.8) / cell);
    const j = Math.floor((y + 0.2) / cell);
    const k = Math.floor((z + 0.8) / cell);
    return i < 0 || j < 0 || k < 0 || i >= G || j >= G || k >= G ? -1 : i + G * (j + G * k);
  };
  const dens = new Float32Array(G * G * G);
  for (const l of leaves) {
    const c = at(...l.p);
    if (c >= 0) dens[c] += 20000 / leafCount;
  }
  // For each cell, the foliage beyond it toward +x -x +y -y +z -z, summed in one sweep per direction.
  const beyond = [1, G, G * G].flatMap((stride) =>
    [1, -1].map((way) => {
      const sum = new Float32Array(dens.length);
      for (let n = 0; n < dens.length; n++) {
        const c = way > 0 ? dens.length - 1 - n : n;
        const on = Math.floor(c / stride) % G;
        if (way > 0 ? on < G - 1 : on > 0) sum[c] = sum[c + way * stride] + dens[c + way * stride];
      }
      return sum.map((v) => Math.exp(-v * 0.042));
    }),
  );
  const open = (p: V3) => {
    const c = at(...p);
    return beyond.map((b) => (c < 0 ? 1 : b[c]));
  };

  const leafData: number[] = [];
  for (const l of leaves) leafData.push(...l.p, ...l.axis, ...l.n, l.size, r(), l.fall, ...open(l.p));

  // What lies or stands in the meadow, drawn as leaves too: 2 = litter, thickest under the crown; 3 = a flower.
  const ground: number[] = [];
  for (let i = 0; i < 3600; i++) {
    const flower = i >= 2900;
    const x = flower ? (r() * 2 - 1) * 2.6 : (r() + r() + r() - 1.5) * 1.15;
    const n = norm(r() - 0.5, flower ? 0.3 : 0.7, 0.9);
    const size = flower ? 0.012 + r() * 0.008 : 0.015 + r() * 0.009;
    ground.push(x, 0, r(), ...norm(r() - 0.5, (r() - 0.5) * 0.5, r() - 0.5), ...n, size, r(), flower ? 3 : 2, 0.7, 0.7, 0.6, 0.8, 0.9, 0.9);
  }

  // Limbs as ribbons turned to the viewer and shaded round; along a limb the ribbon runs on unbroken.
  const limb: number[] = [];
  const along = new Float64Array(P.length);
  const dir = (a: number, b: number) => {
    const x = P[b][0] - P[a][0];
    const y = P[b][1] - P[a][1];
    const l = Math.hypot(x, y) || 1;
    return [-y / l, x / l];
  };
  for (let i = 1; i < P.length; i++) {
    const p = parent[i];
    along[i] = along[p] + 0.018;
    const lead = main[p] === i;
    const s0 = lead && parent[p] >= 0 ? dir(parent[p], i) : dir(p, i);
    const s1 = i < N && main[i] >= 0 ? dir(p, main[i]) : dir(p, i);
    const [o0, o1] = [open(P[p]), open(P[i])];
    const v = (n: number, s: number[], w: number, rad: number, o: number[]) => limb.push(...P[n], s[0], s[1], w, rad, along[n], ...o);
    const r0 = lead ? girth[p] : Math.min(girth[p], girth[i] * 1.25);
    v(p, s0, -1, r0, o0);
    v(p, s0, 1, r0, o0);
    v(i, s1, -1, girth[i], o1);
    v(i, s1, -1, girth[i], o1);
    v(p, s0, 1, r0, o0);
    v(i, s1, 1, girth[i], o1);
  }
  return { leaves: new Float32Array(leafData), ground: new Float32Array(ground), limbs: new Float32Array(limb), wood: (wood - 1) * 6 };
}

// ---------------- shaders ----------------

const COMMON = `#version 300 es
precision highp float;
uniform vec4 uV;            // world -> clip: scale, offset
uniform float uT, uMask, uBot, uTopY, uPx, uStars;
uniform vec3 uSun[3], uCol[3];
uniform float uSize[3];
uniform vec3 uSkyT, uSkyM, uSkyL, uAmb, uBg;
uniform float uVeil;        // 1 in a phone's small picture: only a breath of sky and land, the tree stands on the page itself
uniform vec2 uRes;          // the picture's size in pixels where it fades out all round; else x is 0, or -1 where it fills the screen
uniform float uLeaf, uBloom, uFresh, uTurn, uLitter, uSnow, uDry, uFlow, uFall, uCloud, uFlies;
const vec3 WHITE=vec3(.8,.82,.86);
float hash(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }
float noise(vec2 p){ vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),f.x),f.y); }
float fbm(vec2 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*noise(p); p=p*2.03+7.1; a*=.5; } return s; }
// Gusts roll across from the left; lulls between them.
float gust(float x){ float t=uT*.55-x*.9; return .45+.35*sin(t)+.25*sin(t*2.3+1.7)*sin(t*.37)+.15*sin(t*4.1); }
vec3 sway(vec3 p){ float g=gust(p.x), h=max(p.y,0.), r=length(p.xz);
  p.x+=h*h*.03*g + r*.012*sin(uT*1.3+p.y*7.+p.z*5.)*g;
  p.y+=r*.012*sin(uT*1.7+p.x*6.+p.z*4.)*g; return p; }
// how far below the crest something dep (0..1) towards us stands: where the picture fills the screen, down to its edge
float down(float dep){ return uRes.x<-.5?max(.1-uBot,.24)*dep:.24*dep; }
float meadow(float x){ return .012+.02*sin(x*1.3+.4)-.012*x*x*.3+.006*sin(x*4.1); }
vec3 skyAt(float y){ float e=clamp(y/uTopY,0.,1.); return mix(mix(uSkyL,uSkyM,smoothstep(0.,.45,e)),uSkyT,smoothstep(.3,1.05,e)); }
vec3 sunAt(int i, vec3 p, out vec3 L){ vec3 s=uSun[i]; s.y=max(s.y,.12); L=s-p; float d=length(L); L/=d; return uCol[i]/(.55+.55*d*d); }
float openTo(vec3 L, vec3 a, vec3 b){ vec3 w=L*L; return dot(w,vec3(L.x>0.?a.x:a.y, L.y>0.?a.z:b.x, L.z>0.?b.y:b.z)); }
`;
/** what only the fragment shaders share: the way out of the picture */
const PAINT = `
// How far a point has gone over into the page around the picture: the near ground melts into the page below it;
// a picture on its own (uRes) dissolves on every side, unevenly, like mist.
float gone(float y){
  if(uRes.x<-.5) return 0.;
  if(uRes.x<.5) return smoothstep(uBot*.12,uBot*.92,y);
  vec2 e=gl_FragCoord.xy/uRes*2.-1.; float asp=uRes.x/uRes.y;
  float m=fbm(e*vec2(asp,1.)*1.7+vec2(uT*.02,3.))-.5;
  vec2 q=pow(abs(e),vec2(2.4)); float d=pow(q.x+q.y,1./2.4)+m*.26*min(1.,1.15/asp);
  float a=clamp((d-.2)/.8,0.,1.); a=a*a*a*(a*(a*6.-15.)+10.); return max(a,smoothstep(.9,1.,max(abs(e.x),abs(e.y)))); }
// ... the fainter, the further the hour's light is from the page's: no black hole in a white page at night
float veil(){ return uVeil*mix(.3,.82,smoothstep(.12,.55,abs(dot(uBg-pow(uSkyM,vec3(1./2.2)),vec3(.3,.55,.15))))); }
// Straight from a night sky to a white page leads through grey; go by way of the colour's own bright hue.
vec3 leave(vec3 c, float a){
  if(uRes.x<.5) return mix(c,uBg,a);
  const vec3 L=vec3(.3,.55,.15); float top=max(c.r,max(c.g,c.b))+.02;
  vec3 via=mix(mix(c,vec3(1),.06)*min(.92/top,3.),uBg,.55); via=mix(mix(c,uBg,.5),via,smoothstep(.1,.6,dot(uBg-c,L)));
  return mix(mix(c,via,a),mix(via,uBg,a),a); }
vec4 done(vec3 c, float y, float thin){
  if(uMask>.5) return vec4(0,0,0,1);
  c=c/(1.+max(max(c.r,max(c.g,c.b))-.75,0.)*.8);
  c=pow(max(c,0.),vec3(1./2.2));
  return vec4(leave(c,1.-(1.-gone(y))*(1.-thin)),1);
}
`;
const FULL = `in vec2 a0; out vec2 v; void main(){ v=(a0-uV.zw)/uV.xy; gl_Position=vec4(a0,0,1); }`;

const SKY = `in vec2 v; out vec4 o; void main(){
  vec3 c=skyAt(v.y), glow=vec3(0), lit=vec3(0); vec4 disc=vec4(0);
  for(int i=0;i<3;i++){ float d=length(v-uSun[i].xy), r=uSize[i];
    float core=smoothstep(r,r*.82,d);
    glow+=uCol[i]*(.5*exp(-d/(r*.9))+.07*exp(-d*2.6)); disc=max(disc,core*vec4(mix(uCol[i]/max(uCol[i].r,max(uCol[i].g,uCol[i].b)),vec3(1),.55)*1.6,1)*min(1.,length(uCol[i])*6.));
    lit+=uCol[i]*exp(-d*2.2); if(uMask>.5) { lit*=0.; glow+=uCol[i]*core*3.; } }
  if(uMask>.5){ o=vec4(min(glow*.35,1.),1); return; }
  vec2 g=v*58.; vec2 id=floor(g); float h=hash(id), big=pow(hash(id+5.),6.);
  float st=smoothstep(.05+.12*big,.0,length(fract(g)-.5-.6*vec2(hash(id+3.)-.5,hash(id+9.)-.5)))*step(.84,h)*(.3+.9*big)*(.75+.25*sin(uT*(1.+h*2.)+h*90.));
  c+=uStars*st*vec3(.8,.9,1.1)*smoothstep(0.,.5,v.y);
  vec2 q=vec2(v.x*1.1-uT*.006,v.y*3.2); float f=fbm(q+fbm(q*1.7)*.6);
  float cl=smoothstep(.56-.2*uCloud,.88-.2*uCloud,f)*smoothstep(.12,.45,v.y);
  c=mix(c,skyAt(v.y*.45)*.75+uAmb*.25+lit*.1,cl*.6);
  o=done(mix(c+glow,disc.rgb,disc.a),v.y,veil()*(1.-.8*disc.a)); }`;

const LAND = `in vec2 v; out vec4 o; void main(){
  vec3 c=vec3(0), s=vec3(0); float a=0.;
  for(int i=0;i<3;i++) s+=uCol[i]*exp(-abs(v.x-uSun[i].x)*.7);
  for(int i=0;i<3;i++){ float k=float(i);
    float b=.17-.05*k+(.09-.02*k)*(fbm(vec2(v.x*(.9+k*.5)+k*17.,k))-.5)*2.;
    float h=b+k*(.02*fbm(vec2(v.x*16.,k*5.))+.007*sqrt(noise(vec2(v.x*48.,k))));
    float e=smoothstep(h,h-uPx*1.5,v.y);
    vec3 l=mix(uSkyL*.8+uAmb*.15,vec3(.05,.085,.045)*(uAmb*1.6+s*.22),.38+.26*k);
    l=mix(l,WHITE*(uAmb*.8+s*.12),uSnow*(.4+.45*noise(vec2(v.x*30.,v.y*60.+k*9.))));
    l=mix(l,uSkyL*.85,.45*smoothstep(b,b-.13,v.y));
    c=a>0.?mix(c,l,e):l; a=max(a,e); }
  float h=meadow(v.x), e=smoothstep(h,h-uPx*1.5,v.y);
  vec3 g=mix(vec3(.05,.085,.02),vec3(.12,.095,.045),uDry)*(uAmb*.9+s*.35)*(.75+.5*noise(v*vec2(14.,60.)));
  g=mix(g,WHITE*(uAmb*.85+s*.17)*(.86+.2*fbm(v*vec2(5.,26.)))*(1.-.2*exp(-v.x*v.x*7.)),smoothstep(0.,.6,uSnow));
  c=mix(c,g,e); a=max(a,e);
  if(a<.01) discard; o=done(c,v.y,veil()); o.a=a; }`;

const TRAIL_V = `in vec4 a0; in vec3 a1; out vec4 v; void main(){ v=vec4(a1*a0.w,a0.z); gl_Position=vec4(a0.xy*uV.xy+uV.zw,0,1); }`;
const TRAIL = `in vec4 v; out vec4 o; void main(){ float e=1.-v.a*v.a; o=vec4(pow(v.rgb*e,vec3(1./1.6))*(uRes.x>.5?1.-gone(0.):1.),1); }`;

const LIMB_V = `in vec3 a0; in vec4 a1; in float a2; in vec3 a3; in vec3 a4;
out vec3 p,A,B; out vec4 q; void main(){
  p=sway(a0); p.xy+=a1.xy*a1.z*(max(a1.w,uPx*(a1.w<.001?.3:.45))+uSnow*min(.0022,a1.w*1.5)*max(a1.y*a1.z,0.)); q=vec4(a1.xy*1.,a1.z,a2); A=pow(a3,vec3(uLeaf));B=pow(a4,vec3(uLeaf));
  gl_Position=vec4(p.xy*uV.xy+uV.zw,-p.z*.4,1); }`;
const LIMB = `in vec3 p,A,B; in vec4 q; out vec4 o; void main(){
  float w=q.z, bark=noise(vec2(w*5.+q.w*6.,q.w*34.))*.6+noise(vec2(w*13.,q.w*90.))*.4;
  w=clamp(w+(bark-.5)*.55,-1.,1.);
  vec3 n=vec3(q.xy*w,sqrt(1.-w*w*.96));
  vec3 alb=mix(vec3(.07,.048,.034),vec3(.21,.16,.12),bark);
  alb=mix(alb,WHITE,uSnow*smoothstep(.12,.5,n.y+(bark-.5)*.5));
  vec3 c=alb*uAmb*(.3+.8*B.y)*(.7+.3*n.y);
  for(int i=0;i<3;i++){ vec3 L,I=sunAt(i,p,L); c+=alb*I*max(dot(n,L)*.8+.2,0.)*openTo(L,A,B); }
  c*=.55+.45*smoothstep(-.01,.09,p.y);
  o=done(c,p.y,0.); }`;

const LEAF_V = `in vec2 a0; in vec3 a1,a2,a3,a4,a5,a6; out vec2 u; out vec3 p,n,A,B; out float hue, kind, tint;
void main(){
  float s=a4.x, id=a4.y, g=gust(a1.x), turn;
  p=sway(a1); vec3 ax=a2, N=a3; kind=0.;
  bool pink=fract(id*17.3)<uBloom;
  // Colour starts at the top and the outside, in patches, and reaches the shade last.
  tint=smoothstep(0.,.4,uTurn*1.4-.35*fract(id*23.1)-.4*(1.-a5.z)-.25*noise(a1.xy*4.+a1.z*3.));
  s*=1.-.3*uFresh;
  if(pink) kind=1.;
  // Every leaf turns on its stalk at its own pace, harder when the gust reaches it.
  turn=(sin(uT*(3.+id*5.)+id*60.)*.55+sin(uT*(1.1+id)+id*30.)*.35)*(.25+g*.9);
  if(a4.z>1.5){ bool fl=a4.z>2.5; float dep=a1.z;
    p=vec3(a1.x,meadow(a1.x)-down(uRes.x<-.5?pow(dep,1.4):dep)+(fl?.03+.02*dep:.006+.012*fract(id*9.)),dep*.9-.04); turn*=fl?.3:.04;
    s*=(.7+.6*dep)*step(fract(id*41.),fl?uFlow:uLitter); if(fl){ p.x+=.012*g; kind=2.; } else { kind=uTurn<.5?3.:0.; tint=1.; } }
  else if(a4.z>.5){ s*=step(fract(id*5.3),uFall); if(pink) kind=3.; float T=11.+id*13., c=fract(uT/T+id*7.), k=clamp((c-.35)/.5,0.,1.);
    p.x+=k*(.45+id*.7)+sin(k*17.+id*9.)*.035*k; p.y=mix(p.y,-.015-.03*id,k*(.55+.45*k)); p.z=mix(p.z,.75,k);
    turn+=k*24.; ax=normalize(ax+vec3(sin(k*21.),cos(k*16.),0.)*step(.001,k));
    s*=(1.+k*.5)*(1.-smoothstep(.93,1.,c))*smoothstep(0.,.05,c); }
  vec3 side=normalize(cross(N,ax)); N=cross(ax,side);
  float cs=cos(turn), sn=sin(turn); vec3 S=side*cs+N*sn; n=N*cs-side*sn;
  if(kind>.5&&kind<2.5) p+=(ax*a0.x+S*a0.y)*s*(kind<1.5?.95:.62); else { if(kind>2.5) s*=.7; p+=ax*(a0.x*.5+.5)*s+S*a0.y*s*.34; }
  u=a0; A=pow(a5,vec3(uLeaf));B=pow(a6,vec3(uLeaf)); hue=id;
  gl_Position=vec4(p.xy*uV.xy+uV.zw,-p.z*.4,1); }`;
const LEAF = `in vec2 u; in vec3 p,n,A,B; in float hue, kind, tint; out vec4 o; void main(){
  bool flower=kind>.5&&kind<2.5; float x=u.x*.5+.5, w=sqrt(x)*(1.-x)*2.6*(1.-.15*x), e=w-abs(u.y), fw=fwidth(u.y)+.02, r=length(u);
  if(flower) e=.72+.24*cos(atan(u.y,u.x)*5.+hue*40.)-r;
  float cov=clamp(e/fw+.5,0.,1.); if(cov<.3) discard;
  vec3 N=normalize(n); if(N.z<0.) N=-N;
  vec3 alb=mix(vec3(.03,.1,.022),vec3(.085,.17,.028),fract(hue*7.3)); alb=mix(alb,vec3(.24,.2,.03),step(.985,fract(hue*31.7))*.6);
  alb=mix(alb,mix(vec3(.13,.23,.035),vec3(.2,.29,.05),fract(hue*7.3)),uFresh);
  float f=fract(hue*11.9)*.55+.45*noise(p.xy*5.);
  alb=mix(alb,f<.45?mix(vec3(.5,.33,.03),vec3(.55,.21,.02),f/.45):mix(vec3(.55,.21,.02),vec3(.36,.045,.02),(f-.45)/.55),tint);
  alb*=1.-.25*smoothstep(.12,.0,abs(u.y));
  vec3 thru=mix(vec3(1.9,1.5,.4),vec3(1.5,1.1,.5),tint);
  if(kind>.5){ float h=fract(hue*3.7); thru=vec3(.9);
    alb=mix(vec3(.74,.42,.5),vec3(.82,.68,.71),h);
    if(kind>1.5&&kind<2.5) alb=h<.4?vec3(.7,.7,.66):h<.75?vec3(.7,.48,.04):vec3(.36,.2,.6);
    if(flower) alb=mix(kind>1.5?vec3(.6,.36,.03):vec3(.5,.1,.17),alb,smoothstep(.08,.34,r)); }
  float up=A.z, face=B.y;
  vec3 c=alb*uAmb*(.05+.8*up+.75*face*face)*(.7+.3*N.y)*1.55;
  for(int i=0;i<3;i++){ vec3 L,I=sunAt(i,p,L); float d=dot(N,L), op=openTo(L,A,B);
    vec3 H=normalize(L+vec3(0,0,1));
    c+=I*op*(alb*max(d,0.)*2.1 + alb*thru*max(-d,0.)*1.15 + .06*pow(max(dot(N,H),0.),24.)); }
  if(kind>.5) c+=alb*uAmb*(kind>2.5?.6:.22);
  o=done(c,p.y,0.); o.a=cov; }`;

const GRASS_V = `in vec4 a0; in float a1; out vec3 p; out vec2 q; void main(){
  float x=a0.x, dep=a0.y, near=down(1.); p=vec3(x,meadow(x)-down(dep),dep*.9-.06);
  float H=(.016+.026*a0.z)*(.6+5.4*near*dep)*(1.-.5*uSnow);
  p.x+=a1*(.0016+.002*dep)+a0.w*H*((a0.z-.5)*.9+gust(x)*.5+.12*sin(uT*3.+x*30.+a0.z*9.)); p.y+=a0.w*H; q=vec2(a0.w,a0.z);
  gl_Position=vec4(p.xy*uV.xy+uV.zw,-p.z*.4,1); }`;
const GRASS = `in vec3 p; in vec2 q; out vec4 o; void main(){
  vec3 alb=mix(vec3(.03,.055,.012),mix(vec3(.12,.2,.035),vec3(.24,.25,.07),q.y*q.y),q.x), s=vec3(0);
  alb=mix(alb,mix(vec3(.07,.05,.025),vec3(.3,.23,.11),q.x),uDry*(.6+.4*q.y));
  alb=mix(alb,WHITE*.9,smoothstep(0.,.6,uSnow)*(1.-.75*q.x*step(.9,q.y)));
  for(int i=0;i<3;i++){ vec3 L,I=sunAt(i,p,L); s+=I*(.35+.65*abs(L.x)); }
  float shade=1.-.55*exp(-p.x*p.x*5.)*(.3+.7*uLeaf); s*=mix(1.,.36,uSnow);
  o=done(alb*(uAmb*1.1+s*.5*shade),p.y,veil()); }`;

// Snowflakes, or on a summer night fireflies over the grass.
const MOTE_V = `in vec4 a0; uniform float uFly; out float a; out float d; void main(){ d=a0.z; vec2 p; float W=1./uV.x+.1;
  if(uFly>.5){ p=vec2((a0.x*2.-1.)*W,.02+.3*a0.y*a0.y-.1*d)+.05*vec2(sin(uT*(.3+d*.3)+a0.w*40.),sin(uT*(.4+a0.x*.3)+a0.w*70.)*.6);
    a=uFlies*uStars*pow(max(sin(uT*(.7+a0.w*.7)+a0.y*50.),0.),2.); gl_PointSize=.07/uPx*(.5+.5*d); }
  else { float H=uTopY-uBot, k=fract(a0.y-uT*(.03+.035*d)); p=vec2(0,uBot+k*H);
    p.x=(fract(a0.x+uT*(.006+.012*d)+.012*sin(uT*(.6+a0.w)+a0.w*50.))*2.-1.)*W;
    a=uSnow*(.45+.5*d)*(1.-smoothstep(uBot*.15,uBot*.75,p.y)); gl_PointSize=max((.004+.011*d*d)/uPx,1.6); }
  gl_Position=vec4(p*uV.xy+uV.zw,0,1); }`;
const MOTE = `in float a,d; uniform float uFly; out vec4 o; void main(){ float r=length(gl_PointCoord-.5)*2.;
  float in_=uRes.x>.5?1.-gone(0.):1.;
  if(uFly>.5){ o=in_*vec4(vec3(.75,1.,.25)*(exp(-r*r*9.)*.45+smoothstep(.2,.05,r))*a*smoothstep(1.,.7,r),0); return; }
  vec3 c=min(pow(uAmb+.2*(uCol[0]+uCol[1]+uCol[2]),vec3(1./2.2)),1.); o=in_*vec4(c,1)*a*smoothstep(1.,.25,r); }`;

const POST_V = `in vec2 a0; out vec2 v; void main(){ v=a0; gl_Position=vec4(a0,0,1); }`;
// Shafts of light: smear the suns' glare, as cut out by the crown, away from each sun.
const RAYS = `in vec2 v; uniform sampler2D uTex; out vec4 o; void main(){ vec3 c=vec3(0);
  float j=hash(gl_FragCoord.xy*.37);
  for(int i=0;i<3;i++){ vec2 s=uSun[i].xy*uV.xy+uV.zw, d=s-v; float far=length(d/uV.xy); vec3 a=vec3(0);
    for(int k=0;k<22;k++){ float t=(float(k)+j)/22.; a+=texture(uTex,(v+d*t)*.5+.5).rgb*(.35+.65*t); }
    c+=a/22.*exp(-far*1.7); }
  o=vec4(c,1); }`;
const GLOW = `in vec2 v; uniform sampler2D uTex; uniform float uGain; out vec4 o; void main(){ vec2 u=v*.5+.5; vec2 e=.7/vec2(textureSize(uTex,0));
  vec3 c=(texture(uTex,u+e).rgb+texture(uTex,u-e).rgb+texture(uTex,u+vec2(e.x,-e.y)).rgb+texture(uTex,u+vec2(-e.x,e.y)).rgb)*.25;
  float y=(v.y-uV.w)/uV.y; o=vec4(c*uGain*(uRes.x>.5?1.-gone(y):1.-smoothstep(uBot*.05,uBot*.6,y)),1); }`;

// ---------------- running it ----------------

const TINT = [
  [1.08, 0.98, 0.78],
  [0.9, 1, 1.22],
  [1.14, 0.86, 0.68],
];
const WEIGHT = [1.15, 1, 0.82];
const TRAIL_LEN = 170;

type Fit = 'page' | 'alone' | 'wall' | 'app';

export interface Scene {
  /** show another season or hour; the picture drifts over to it */
  show(m: Moment): void;
  /** hold still, drawing nothing, while it can't be seen */
  pause(on: boolean): void;
  /** at most this many frames a second; 0: a still picture, which only follows the hour */
  pace(fps: number): void;
  stop(): void;
}

/** Draw into `canvas` until stopped. The meadow melts into the background of `page` below it; 'alone': the
 *  picture melts into it on every side; 'wall': it fills the screen, behind a desktop's icons and bars.
 *  Returns null where WebGL 2 is missing. */
export function startScene(canvas: HTMLCanvasElement, page: HTMLElement, moment: Moment, fit: Fit = 'page'): Scene | null {
  let scene = run(canvas, page, moment, fit);
  if (!scene) return null;
  let paused = false;
  let fps: number | undefined;
  // The system can take the graphics away (an app in the background, a restarted driver), which leaves a black
  // canvas: hide it, and begin again once they are back.
  const lost = (e: Event) => {
    e.preventDefault();
    canvas.style.visibility = 'hidden';
    scene?.stop(true);
    scene = null;
  };
  const back = () => {
    scene?.stop(true);
    scene = run(canvas, page, moment, fit);
    if (fps !== undefined) scene?.pace(fps);
    if (paused) scene?.pause(true);
    canvas.style.visibility = '';
  };
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', back);
  return {
    show: (m) => {
      moment = m;
      scene?.show(m);
    },
    pause: (on) => {
      paused = on;
      scene?.pause(on);
    },
    pace: (most) => {
      fps = most;
      scene?.pace(most);
    },
    stop: () => {
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', back);
      scene?.stop();
    },
  };
}

function run(canvas: HTMLCanvasElement, page: HTMLElement, moment: Moment, fit: Fit): (Scene & { stop(gone?: boolean): void }) | null {
  const alone = fit === 'alone' || fit === 'app';
  const wall = fit === 'wall';
  const ctx = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'low-power' });
  if (!ctx) return null;
  const gl = ctx;
  const small = Math.min(innerWidth, innerHeight) < 600;
  let still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const asked = still;
  let calm = still; // ... whatever pace is asked for
  let fps = 60;
  // Where frames come too slowly, step down: fewer pixels and leaves, and at the very end a still picture.
  const QUALITY = [
    [2, 1],
    [1.4, 0.75],
    [1, 0.55],
    [0.7, 0.4],
  ];
  let level = 0;
  let slow = 0;
  let seen = 0;

  const shader = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, COMMON + (type === gl.FRAGMENT_SHADER ? PAINT : '') + src);
    gl.compileShader(s);
    return s;
  };
  const program = (vs: string, fs: string) => {
    const p = gl.createProgram()!;
    const [a, b] = [shader(gl.VERTEX_SHADER, vs), shader(gl.FRAGMENT_SHADER, fs)];
    gl.attachShader(p, a);
    gl.attachShader(p, b);
    for (let i = 0; i < 7; i++) gl.bindAttribLocation(p, i, `a${i}`);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost())
      throw new Error([gl.getShaderInfoLog(a), gl.getShaderInfoLog(b), gl.getProgramInfoLog(p)].join('\n'));
    const at = new Map<string, WebGLUniformLocation | null>();
    return { p, u: (n: string) => (at.has(n) ? at.get(n)! : (at.set(n, gl.getUniformLocation(p, n)), at.get(n)!)) };
  };
  type Prog = ReturnType<typeof program>;
  /** A vertex array; each part is [buffer, sizes of its attributes, per instance?]. */
  const mesh = (...parts: [WebGLBuffer, number[], boolean?][]) => {
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    let i = 0;
    for (const [buf, sizes, each] of parts) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      const stride = sizes.reduce((a, b) => a + b, 0) * 4;
      let off = 0;
      for (const n of sizes) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride, off);
        if (each) gl.vertexAttribDivisor(i, 1);
        off += n * 4;
        i++;
      }
    }
    return vao;
  };
  const buffer = (data: Float32Array, use: number = gl.STATIC_DRAW) => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, use);
    return b;
  };

  const P = {
    sky: program(FULL, SKY),
    land: program(FULL, LAND),
    trail: program(TRAIL_V, TRAIL),
    limb: program(LIMB_V, LIMB),
    leaf: program(LEAF_V, LEAF),
    grass: program(GRASS_V, GRASS),
    mote: program(MOTE_V, MOTE),
    rays: program(POST_V, RAYS),
    glow: program(POST_V, GLOW),
  };
  const tree = growTree(small ? 22000 : 34000);
  const leafCount = tree.leaves.length / 18;
  const quad = buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
  const full = mesh([quad, [2]]);
  const limbs = mesh([buffer(tree.limbs), [3, 4, 1, 3, 3]]);
  const leaves = mesh([quad, [2]], [buffer(tree.leaves), [3, 3, 3, 3, 3, 3], true]);
  const ground = mesh([quad, [2]], [buffer(tree.ground), [3, 3, 3, 3, 3, 3], true]);
  const motes = mesh([buffer(Float32Array.from({ length: 4 * 700 }, Math.random)), [4]]);
  const trailData = new Float32Array(3 * TRAIL_LEN * 2 * 7);
  const trailBuf = buffer(trailData, gl.DYNAMIC_DRAW);
  const trails = mesh([trailBuf, [4, 3]]);
  const r = seeded(5);
  const blades: number[] = [];
  let half = 1;
  let grass: WebGLVertexArrayObject | null = null;
  let grassBuf: WebGLBuffer | null = null;

  // Two quarter-size targets for the light shafts.
  const target = () => ({ tex: gl.createTexture()!, fb: gl.createFramebuffer()! });
  const [cut, smear] = [target(), target()];

  let [w, h, S, lw, lh] = [0, 0, 1, 1, 1];
  let veil = 0;
  /** the apps' on a phone: from side to side, its top laid over the list (app-scene.html fades it); below it ends like the login page's */
  let foot = false;
  const V = [1, 1, 0, 0];
  const resize = () => {
    // (a whole screen is a lot of pixels, and nobody looks at it closely)
    const most = wall ? Math.min(1.5, Math.sqrt(4e6 / Math.max(1, canvas.clientWidth * canvas.clientHeight))) : 2;
    const dpr = Math.min(devicePixelRatio || 1, most, QUALITY[level][0]);
    w = canvas.width = Math.max(2, Math.round(canvas.clientWidth * dpr));
    h = canvas.height = Math.max(2, Math.round(canvas.clientHeight * dpr));
    foot = fit === 'app' && canvas.clientWidth < 600;
    S = wall ? Math.min(h * 0.5, w * 0.5) : foot ? Math.min(h * 0.62, w * 0.7) : alone ? Math.min(h * 0.54, w * 0.6) : Math.min(h * 0.6, w * 0.7);
    veil = fit === 'alone' && canvas.clientWidth < 600 ? 1 : 0;
    V[0] = (2 * S) / w;
    V[1] = (2 * S) / h;
    V[3] = -1 + (wall ? 0.46 : 0.3);
    half = 1 / V[0];
    lw = Math.max(1, w >> 2);
    lh = Math.max(1, h >> 2);
    for (const t of [cut, smear]) {
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, lw, lh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      for (const [k, v] of [
        [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
        [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
        [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
      ])
        gl.texParameteri(gl.TEXTURE_2D, k, v);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
    }
    blades.length = 0;
    const n = Math.min(wall ? 30000 : 16000, Math.round(half * 2 * (wall ? 8000 : 4200)));
    for (let i = 0; i < n; i++) {
      const [x, d, k] = [(r() * 2 - 1) * (half + 0.05), r() ** 1.3, r()];
      blades.push(x, d, k, 0, -1, x, d, k, 0, 1, x, d, k, 1, 0);
    }
    if (grassBuf) gl.deleteBuffer(grassBuf);
    if (grass) gl.deleteVertexArray(grass);
    grass = mesh([(grassBuf = buffer(new Float32Array(blades))), [4, 1]]);
  };

  // ---- the suns ----
  let sys: Body[] = spawn();
  let shine = still ? 1 : 0;
  let leaving = false;
  const past: number[][][] = [];
  let sinceMark = 0;
  const sunPos = new Float32Array(9);
  const sunCol = new Float32Array(9);
  const sunSize = new Float32Array(3);
  let [bg, sinceDay] = [[1, 1, 1], 9];
  let goal = sceneAt(moment);
  let { season, day } = goal;
  let drift = 0; // seconds left of the change to a newly picked moment

  const step = (dt: number) => {
    advance(sys, dt);
    if (sys.some((b) => Math.hypot(...b.p) > LOST)) leaving = true;
    shine = Math.min(1, Math.max(0, shine + (leaving ? -dt / 2 : dt / 1.6)));
    if (leaving && !shine) {
      sys = spawn();
      past.length = 0;
      leaving = false;
    }
    sinceMark += dt;
    if (sinceMark > 0.05) {
      sinceMark = 0;
      past.push(sys.map((b) => [...b.p]));
      if (past.length > TRAIL_LEN) past.shift();
    }
  };

  const place = () => {
    const topY = ((1 - V[3]) / V[1]) * (foot ? 0.86 : alone ? 0.93 : wall ? 0.95 : 1);
    // Low in the sky they roam beside the tree. High up they keep to the open air over the crown: a tighter
    // system, seen more nearly edge-on, so it stays clear of the leaves.
    const high = Math.min(1, Math.max(0, (day.y - 0.3) / 0.4));
    const room = topY - 1;
    const wide = Math.min(half * 0.42, topY * 0.46);
    const k = wide + (Math.min(wide, room * 0.95) - wide) * high;
    const tilt = 0.52 - 0.3 * high;
    const ox = day.x * Math.min(half * 0.62, 1.25);
    const oy = day.y * topY + (1 + room * 0.52 - day.y * topY) * high;
    const seen = past.map((at) => at.map((q) => project(q, tilt)));
    sys.forEach((b, i) => {
      const [x, y, z] = project(b.p, tilt);
      sunPos.set([ox + x * k, oy + y * k, -0.5 + z * 0.25], i * 3);
      sunSize[i] = 0.034 * WEIGHT[i] * day.size * (1 + z * 0.16);
      const power = day.power * 0.42 * WEIGHT[i] * shine * (1 + z * 0.12);
      sunCol.set(TINT[i].map((t, c) => t * day.sun[c] * power), i * 3);
    });
    // The path each sun has just come along, as a ribbon thinning into the past.
    let o = 0;
    const n = past.length;
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < TRAIL_LEN; j++) {
        const a = seen[Math.min(j, n - 1)];
        const b = seen[Math.min(j + 1, n - 1)];
        const last = j >= n - 1;
        const [x, y] = a && !last ? [ox + a[i][0] * k, oy + a[i][1] * k] : [sunPos[i * 3], sunPos[i * 3 + 1]];
        const [x2, y2] = b && j < n - 2 ? [ox + b[i][0] * k, oy + b[i][1] * k] : [sunPos[i * 3], sunPos[i * 3 + 1]];
        const l = Math.hypot(x2 - x, y2 - y) || 1;
        const age = Math.min(1, j / Math.max(1, n - 1));
        const thick = 0.001 + 0.0055 * age * age * (0.5 + day.size / 2);
        // Stops short of the sun's own disc.
        const clear = Math.min(1, Math.max(0, Math.hypot(sunPos[i * 3] - x, sunPos[i * 3 + 1] - y) / sunSize[i] - 1));
        for (const s of [-1, 1]) {
          trailData.set([x - ((y2 - y) / l) * s * thick, y + ((x2 - x) / l) * s * thick, s, age * age * 0.34 * clear], o);
          trailData.set(sunCol.subarray(i * 3, i * 3 + 3), o + 4);
          o += 7;
        }
      }
  };

  const T0 = 40;
  const draw = (time: number) => {
    const use = (p: Prog, mask = 0) => {
      gl.useProgram(p.p);
      gl.uniform4fv(p.u('uV'), V);
      gl.uniform1f(p.u('uT'), T0 + time);
      gl.uniform1f(p.u('uMask'), mask);
      gl.uniform2f(p.u('uRes'), alone && !foot ? w : wall ? -1 : 0, h);
      gl.uniform1f(p.u('uVeil'), veil);
      gl.uniform1f(p.u('uBot'), (-1 - V[3]) / V[1]);
      gl.uniform1f(p.u('uTopY'), (1 - V[3]) / V[1]);
      gl.uniform1f(p.u('uPx'), 1 / S);
      gl.uniform1f(p.u('uStars'), day.stars);
      gl.uniform3fv(p.u('uSun'), sunPos);
      gl.uniform3fv(p.u('uCol'), sunCol);
      gl.uniform1fv(p.u('uSize'), sunSize);
      gl.uniform3fv(p.u('uSkyT'), day.top);
      gl.uniform3fv(p.u('uSkyM'), day.mid);
      gl.uniform3fv(p.u('uSkyL'), day.low);
      gl.uniform3fv(p.u('uAmb'), day.amb);
      gl.uniform3fv(p.u('uBg'), bg);
      for (const [n, v] of [
        ['uLeaf', season.leaf],
        ['uBloom', season.bloom],
        ['uFresh', season.fresh],
        ['uTurn', season.turn],
        ['uLitter', season.litter],
        ['uSnow', season.snow],
        ['uDry', season.dry],
        ['uFlow', season.flowers],
        ['uFall', season.fall],
        ['uCloud', season.cloud],
        ['uFlies', season.flies],
      ] as const)
        gl.uniform1f(p.u(n), v);
      return p;
    };
    const world = (mask: number) => {
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(full);
      use(P.sky, mask);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.enable(gl.BLEND);
      if (!mask) {
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.bindVertexArray(trails);
        gl.bindBuffer(gl.ARRAY_BUFFER, trailBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, trailData);
        use(P.trail);
        for (let i = 0; i < 3; i++) gl.drawArrays(gl.TRIANGLE_STRIP, i * TRAIL_LEN * 2, TRAIL_LEN * 2);
      }
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindVertexArray(full);
      use(P.land, mask);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
      if (!mask) {
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      }
      gl.bindVertexArray(limbs);
      use(P.limb, mask);
      gl.drawArrays(gl.TRIANGLES, 0, season.leaf < 0.7 ? tree.limbs.length / 14 : tree.wood);
      gl.bindVertexArray(leaves);
      use(P.leaf, mask);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, Math.round(leafCount * QUALITY[level][1] * season.leaf));
      if (!mask && season.litter + season.flowers > 0) {
        gl.bindVertexArray(ground);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, tree.ground.length / 18);
      }
      gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      if (!mask) {
        gl.bindVertexArray(grass);
        use(P.grass);
        gl.drawArrays(gl.TRIANGLES, 0, blades.length / 5);
        gl.disable(gl.DEPTH_TEST);
        const flies = season.flies * day.stars > Math.max(0.01, season.snow);
        if (flies || season.snow > 0.01) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.bindVertexArray(motes);
          gl.uniform1f(use(P.mote).u('uFly'), flies ? 1 : 0);
          gl.drawArrays(gl.POINTS, 0, Math.min(700, Math.round((flies ? 22 : 260) * half)));
        }
      }
    };
    gl.viewport(0, 0, lw, lh);
    gl.bindFramebuffer(gl.FRAMEBUFFER, cut.fb);
    world(1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, smear.fb);
    gl.bindVertexArray(full);
    gl.bindTexture(gl.TEXTURE_2D, cut.tex);
    use(P.rays);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    world(0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
    gl.bindVertexArray(full);
    gl.bindTexture(gl.TEXTURE_2D, smear.tex);
    gl.uniform1f(use(P.glow).u('uGain'), 0.8);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  let raf = 0;
  let last = performance.now();
  let clock = 0;
  const frame = (now: number) => {
    const gap = now - last;
    if (!still && gap < 1000 / fps - 3) return void (raf = requestAnimationFrame(frame));
    const dt = Math.min(0.05, gap / 1000);
    last = now;
    // The first few frames say nothing about speed.
    if (!still && ++seen > 4) slow += gap;
    if (seen === 40 || slow > 1500) {
      const mean = slow / (seen - 4);
      if (mean > Math.max(27, 1400 / fps) && level < QUALITY.length - 1) {
        level = mean > 120 ? QUALITY.length - 1 : level + 1;
        resize();
      } else if (mean > 80) still = calm = true;
      seen = slow = 0;
    }
    clock += dt;
    sinceDay += dt;
    if (sinceDay > 1) {
      sinceDay = 0;
      goal = sceneAt(moment);
      if (!drift) ({ season, day } = goal);
      bg = (getComputedStyle(page).backgroundColor.match(/[\d.]+/g) ?? [255, 255, 255]).slice(0, 3).map((v) => +v / 255);
    }
    if (drift) {
      drift = still ? 0 : Math.max(0, drift - dt);
      const k = drift ? 1 - Math.exp(-dt * 3.5) : 1;
      season = toward(season, goal.season, k);
      day = toward(day, goal.day, k);
    }
    if (!still) step(dt);
    place();
    draw(clock);
    // With reduced motion the picture stands still, but still follows the hour.
    if (still) timer = window.setTimeout(() => frame(performance.now() + 1e4), 60_000);
    else raf = requestAnimationFrame(frame);
  };
  let timer = 0;
  let paused = false;
  // Begin with some history, so the suns arrive with their paths already behind them.
  for (let i = 0; i < 160; i++) step(0.05);
  shine = still ? 1 : 0;
  const ro = new ResizeObserver(() => {
    resize();
    place();
    draw(clock);
  });
  resize();
  ro.observe(canvas);
  frame(last);
  // No frames come while the tab is hidden; don't mistake that for slowness.
  const shown = () => {
    last = performance.now();
    seen = slow = 0;
    // a still picture may be from hours ago
    if (still && !paused && !document.hidden) relit();
  };
  document.addEventListener('visibilitychange', shown);
  const show = (m: Moment) => {
    moment = m;
    goal = sceneAt(m);
    drift = 2;
    sinceDay = 2; // the page's background may be another one by now
    if (!still) return;
    clearTimeout(timer);
    frame(performance.now());
  };
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const relit = () => show(moment);
  scheme.addEventListener('change', relit);
  const stop = (gone = false) => {
    scheme.removeEventListener('change', relit);
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    ro.disconnect();
    document.removeEventListener('visibilitychange', shown);
    if (!gone) gl.getExtension('WEBGL_lose_context')?.loseContext();
  };
  const pause = (on: boolean) => {
    if (on === paused) return;
    paused = on;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    if (on) return;
    shown();
    sinceDay = 9;
    frame(last);
  };
  const pace = (most: number) => {
    // It runs for days: what was too much for a busy moment is tried again.
    if (most && still) {
      calm = asked;
      if (level) {
        level = 0;
        resize();
      }
    }
    const rest = calm || !most;
    if (most) fps = most;
    seen = slow = 0;
    if (rest === still) return;
    still = rest;
    if (still) shine = 1;
    if (paused) return;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    last = performance.now();
    frame(last + 1000);
  };
  return { show, pause, pace, stop };
}
