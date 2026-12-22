import { useEffect, useMemo, useRef, useState } from 'preact/hooks';

// The login page's backdrop: a full-grown tree under a sky lit by the local clock, with three suns behind it
// dancing the Chenciner–Montgomery figure-eight — the one known stable orbit of three equal bodies, each a
// third of a period behind the next. The tree is grown here from a seeded random walk instead of shipped as
// drawing data, so the page only carries this code; its thousands of leaves are drawn once and shaded for
// the hour, and only the suns move.

// Body positions at equal time steps, integrated offline: the suns rush through the crossing and linger in the loops.
const ORBIT = [
  0, 0, -5, 4.5, -10.2, 8.6, -15.8, 11.8, -21.6, 13.8, -27.2, 14.3, -32, 13.5, -35.9, 11.9, -38.8, 9.7, -40.9, 7.4,
  -42.2, 4.9, -43, 2.5, -43.2, 0,
];
const ORBIT_PTS = (() => {
  const q: [number, number][] = [];
  for (let i = 0; i < ORBIT.length; i += 2) q.push([ORBIT[i], ORBIT[i + 1]]);
  // The other quarter-loops are mirror images of the one above.
  const a = q.concat(q.slice(0, -1).reverse().map(([x, y]) => [x, -y] as [number, number]));
  return a.concat(a.slice(1).map(([x, y]) => [-x, -y] as [number, number]));
})();
const DUR = 24;

type RGB = [number, number, number];
const rgb = (h: string): RGB => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255) as RGB;
const hex = (c: RGB) => '#' + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');
const mix = (a: RGB, b: RGB, t: number) => a.map((v, i) => v + (b[i] - v) * t) as RGB;

// The day in key moments, blended in between: sky top / middle / horizon, sunlight, skylight (shadow fill),
// star visibility, how much the three suns blaze (at night they shrink to the novel's 飞星).
const DAY: [number, string, string, string, string, string, number, number][] = [
  [0, '#02040e', '#070d26', '#121834', '#3a4a78', '#141c30', 1, 0.28],
  [5, '#050a22', '#1c2150', '#563a62', '#9a7890', '#262842', 0.75, 0.4],
  [6.5, '#22366c', '#bb6a7c', '#ffb274', '#ffad6a', '#4a4c6c', 0.05, 0.9],
  [9, '#3874c4', '#84b8e8', '#d4eaf6', '#fff0d4', '#6a84a6', 0, 1],
  [12, '#2a70d4', '#70b0ee', '#d8eeff', '#fffaf0', '#7890b4', 0, 1],
  [16, '#3870bc', '#88b2dc', '#eed8b0', '#ffeac4', '#6c809a', 0, 1],
  [18, '#28336c', '#bb5e78', '#ff9850', '#ff9048', '#48405e', 0.1, 0.9],
  [19.5, '#0a1134', '#28285e', '#64385e', '#7a6898', '#20203c', 0.7, 0.4],
  [24, '#02040e', '#070d26', '#121834', '#3a4a78', '#141c30', 1, 0.28],
];

function lookAt(h: number) {
  let i = 0;
  while (DAY[i + 1][0] <= h) i++;
  const a = DAY[i];
  const b = DAY[i + 1];
  const t = (h - a[0]) / (b[0] - a[0]);
  const c = (k: number) => mix(rgb(a[k] as string), rgb(b[k] as string), t);
  const n = (k: number) => (a[k] as number) + ((b[k] as number) - (a[k] as number)) * t;
  // Where the light comes from: the sun crosses from the east (left) at dawn to the west at dusk; at night
  // a dim moon hangs high on the left.
  const day = h > 5.5 && h < 19;
  const p = (h - 5.5) / 13.5;
  const lx = day ? -Math.cos(Math.PI * p) : -0.4;
  const ly = day ? Math.max(0.12, Math.sin(Math.PI * p)) : 0.8;
  return { top: c(1), mid: c(2), low: c(3), sun: c(4), amb: c(5), stars: n(6), blaze: n(7), lx, ly };
}
type Look = ReturnType<typeof lookAt>;

const seeded = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0;
  let t = Math.imul(s ^ (s >>> 15), 1 | s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const f = (v: number) => Math.round(v * 10) / 10;

type Twig = { pts: number[]; w0: number; w1: number; a: number };
type Leaf = { x: number; y: number; a: number; s: number; z: number; k: number };

/** Grow the tree once per screen shape; it is the same tree every time. */
function grow(W: number, H: number) {
  const r = seeded(20261222);
  const S = Math.min(W * 0.62, H * 0.42);
  const bx = W / 2;
  const by = H * 0.955;
  const twigs: Twig[] = [];
  const leaves: Leaf[] = [];
  const cluster = (x: number, y: number, a: number, n: number) => {
    const z = r() * 2 - 1;
    for (let i = 0; i < n; i++) {
      const d = Math.sqrt(r()) * S * 0.11;
      const t = a + (r() - 0.5) * 2.6;
      leaves.push({
        x: x + Math.cos(t) * d,
        y: y + Math.sin(t) * d + d * 0.25,
        a: (a + (r() - 0.5) * 2.4 + 0.5) * 57.3,
        s: S * (0.036 + r() * 0.026),
        z: z + (r() - 0.5) * 0.3,
        k: (r() * 5) | 0,
      });
    }
  };
  const branch = (x: number, y: number, a: number, len: number, w: number, depth: number) => {
    // Bend the limb a little as it goes, and pull it back up when it starts to hang.
    const pts = [x, y];
    let px = x;
    let py = y;
    let pa = a;
    for (let i = 0; i < 3; i++) {
      pa += (r() - 0.5) * 0.35;
      if (pa > -0.15 && pa < Math.PI / 2) pa -= 0.12;
      if (pa > Math.PI / 2 && pa < Math.PI + 0.15) pa += 0.12;
      px += (Math.cos(pa) * len) / 3;
      py += (Math.sin(pa) * len) / 3;
      pts.push(px, py);
    }
    const w1 = w * (depth ? 0.72 : 0.62);
    twigs.push({ pts, w0: w, w1, a: pa });
    if (depth >= 6) cluster(px, py, pa, 2 + ((r() * 3) | 0));
    if (depth >= 9 || w1 < S * 0.003) {
      cluster(px, py, pa, 7 + ((r() * 5) | 0));
      return;
    }
    const n = depth === 0 ? 3 : r() < 0.35 ? 3 : 2;
    const spread = depth === 0 ? 0.62 : 0.42 + r() * 0.25;
    for (let i = 0; i < n; i++) {
      const lead = n === 3 ? i === 1 : i === (r() < 0.5 ? 0 : 1);
      let ca = pa + spread * (i - (n - 1) / 2) * (1 + (r() - 0.5) * 0.5);
      ca += (-Math.PI / 2 - ca) * (depth < 2 ? 0.05 : 0.12);
      branch(px, py, ca, len * (lead ? 0.78 : 0.6 + r() * 0.12), w1 * (lead ? 0.9 : 0.6 + r() * 0.12), depth + 1);
    }
    // Small side shoots along the bigger limbs fill the crown out.
    if (depth >= 2 && depth <= 5 && r() < 0.7) {
      const i = 1 + ((r() * 2) | 0);
      branch(pts[i * 2], pts[i * 2 + 1], pa + (r() < 0.5 ? -1 : 1) * (0.7 + r() * 0.4), len * 0.5, w1 * 0.4, depth + 2);
    }
  };
  branch(bx, by, -Math.PI / 2, S * 0.55, S * 0.16, 0);
  // Fit the grown tree to the screen: crown top below the top edge, not much wider than the view.
  let top = by;
  let wide = 0;
  for (const l of leaves) {
    top = Math.min(top, l.y);
    wide = Math.max(wide, Math.abs(l.x - bx));
  }
  const z = Math.min(1.25, (by - H * 0.05) / (by - top), Math.max(W * 0.62, H * 0.42) / wide);
  // Lean the whole tree so its crown sits mid-screen.
  let mx = 0;
  for (const l of leaves) mx += l.x;
  const dx = (bx - mx / leaves.length) * z * 0.8;
  const sx = (x: number) => bx + dx + (x - bx) * z;
  const sy = (y: number) => by + (y - by) * z;
  for (const t of twigs) {
    for (let i = 0; i < t.pts.length; i += 2) {
      t.pts[i] = sx(t.pts[i]);
      t.pts[i + 1] = sy(t.pts[i + 1]);
    }
    t.w0 *= z;
    t.w1 *= z;
  }
  for (const l of leaves) {
    l.x = sx(l.x);
    l.y = sy(l.y);
    l.s *= Math.sqrt(z);
  }
  // Crown centre and size from where the leaves ended up, for shading and for placing the suns.
  let cx = 0;
  let cy = 0;
  for (const l of leaves) {
    cx += l.x;
    cy += l.y;
  }
  cx /= leaves.length;
  cy /= leaves.length;
  const ds = leaves.map((l) => Math.hypot(l.x - cx, l.y - cy)).sort((a, b) => a - b);
  const R = ds[(ds.length * 0.92) | 0];
  leaves.sort((a, b) => a.z - b.z);
  return { twigs, leaves, cx, cy, R, S, by };
}
type Tree = ReturnType<typeof grow>;

const LEAF = ['#4a7a2c', '#3e6e2a', '#5a8a30', '#36622a', '#6a9036'].map(rgb);
const BARK = rgb('#6a5442');

/** Shade every leaf and limb for the hour as one SVG string: a few thousand nodes, drawn once. */
function paint(t: Tree, L: Look, W: number, H: number) {
  const ln = Math.hypot(L.lx, L.ly, 0.7);
  const lv = [L.lx / ln, -L.ly / ln, 0.7 / ln];
  const lit = (alb: RGB, amb: number, sun: number) => alb.map((v, i) => v * (L.amb[i] * 2.2 * amb + L.sun[i] * 1.5 * sun)) as RGB;
  const leaf = (l: Leaf) => {
    let nx = (l.x - t.cx) / t.R;
    let ny = (l.y - t.cy) / t.R;
    const nz = l.z * Math.sqrt(Math.max(0.05, 1 - nx * nx - ny * ny));
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    const d = (nx * lv[0] + ny * lv[1] + (nz / nl) * lv[2]) * 0.8 + 0.2;
    // Inside the crown is shaded by the leaves around it; leaves turned from the sun still glow a little through.
    const ao = Math.min(1, 0.35 + (0.5 * Math.hypot(l.x - t.cx, l.y - t.cy)) / t.R + 0.25 * l.z);
    return hex(lit(LEAF[l.k], ao, d > 0 ? d * ao : -d * 0.12));
  };
  // The crown is cut into slices by direction, front and back, each its own layer that the wind moves on
  // its own; moving a whole layer costs nothing to redraw, where moving thousands of leaves would.
  const SLICES = 5;
  const back: string[] = Array(SLICES).fill('');
  const front: string[] = Array(SLICES).fill('');
  const color = new Map<Leaf, string>();
  for (const l of t.leaves) {
    const c = leaf(l);
    color.set(l, c);
    const k = Math.min(SLICES - 1, Math.floor(((Math.atan2(l.y - t.cy, l.x - t.cx) + Math.PI) / (2 * Math.PI)) * SLICES));
    (l.z < 0 ? back : front)[k] += `<use href="#lf" fill="${c}" transform="translate(${f(l.x)} ${f(l.y)})rotate(${f(l.a)})scale(${f(l.s)})"/>`;
  }
  const origin = (k: number) => {
    const a = -Math.PI + ((k + 0.5) * 2 * Math.PI) / SLICES;
    return `${f(((t.cx + Math.cos(a) * t.R * 0.3) / W) * 100)}% ${f(((t.cy + Math.sin(a) * t.R * 0.3) / H) * 100)}%`;
  };
  const bark = hex(lit(BARK, 0.7, 0.15));
  const hi = hex(lit(BARK, 0.6, 0.75));
  const limbs = t.twigs.map(({ pts, w0, w1, a }) => {
    // A tapered limb outline, then a strip of light along the side facing the sun.
    const nx = -Math.sin(a);
    const ny = Math.cos(a);
    const L1: string[] = [];
    const R1: string[] = [];
    const H1: string[] = [];
    const side = Math.sign(nx * L.lx - ny * L.ly) || 1;
    for (let i = 0; i < 4; i++) {
      const w = (w0 + (w1 - w0) * (i / 3)) / 2;
      const x = pts[i * 2];
      const y = pts[i * 2 + 1];
      L1.push(`${f(x + nx * w)} ${f(y + ny * w)}`);
      R1.unshift(`${f(x - nx * w)} ${f(y - ny * w)}`);
      H1.push(`${f(x + side * nx * w * 0.45)} ${f(y + side * ny * w * 0.45)}`);
    }
    const hw = f(Math.max(0.4, (w0 + w1) * 0.16));
    return `<path d="M${L1.join('L')}L${R1.join('L')}Z"/><path d="M${H1.join('L')}" stroke="${hi}" stroke-width="${hw}" fill="none" stroke-linecap="round" opacity=".4"/>`;
  });
  // Flared roots where the trunk meets the ground.
  const w = t.twigs[0].w0;
  const bx = t.twigs[0].pts[0];
  const top = f(t.by - w * 1.1);
  const roots = `<path d="M${f(bx - w * 1.5)} ${f(t.by + 4)}C${f(bx - w * 0.6)} ${f(t.by - w * 0.1)} ${f(bx - w * 0.4)} ${f(t.by - w * 0.5)} ${f(bx - w * 0.36)} ${top}L${f(bx + w * 0.36)} ${top}C${f(bx + w * 0.4)} ${f(t.by - w * 0.5)} ${f(bx + w * 0.6)} ${f(t.by - w * 0.1)} ${f(bx + w * 1.6)} ${f(t.by + 4)}Z"/>`;
  // A few leaves torn off the rim of the crown now and then, tumbling downwind to the grass.
  const r = seeded(99);
  const rim = t.leaves.filter((l) => l.z > 0 && Math.hypot(l.x - t.cx, l.y - t.cy) > t.R * 0.7);
  let fall = '';
  for (let i = 0; i < 8 && rim.length; i++) {
    const l = rim[(r() * rim.length) | 0];
    const dx = t.R * (0.5 + r() * 0.9);
    const dy = t.by - 10 - r() * 20 - l.y;
    const sw = t.R * (0.08 + r() * 0.1);
    const path = `M${f(l.x)} ${f(l.y)}c${f(dx * 0.2 + sw)} ${f(dy * 0.15)} ${f(dx * 0.3 - sw)} ${f(dy * 0.35)} ${f(dx * 0.45)} ${f(dy * 0.5)}s${f(dx * 0.35 - sw)} ${f(dy * 0.3)} ${f(dx * 0.55)} ${f(dy * 0.5)}`;
    const dur = f(14 + r() * 12);
    const at = { dur: `${dur}s`, begin: `${f(-r() * dur)}s`, rep: 'repeatCount="indefinite"' };
    const s = f(l.s * 1.5);
    fall +=
      `<g opacity="0"><animateMotion path="${path}" dur="${at.dur}" begin="${at.begin}" keyPoints="0;1;1" keyTimes="0;.5;1" calcMode="linear" ${at.rep}/>` +
      `<animate attributeName="opacity" values="0;1;1;0;0" keyTimes="0;.03;.44;.5;1" dur="${at.dur}" begin="${at.begin}" ${at.rep}/>` +
      `<g><animateTransform attributeName="transform" type="rotate" values="0;360" dur="${f(2.5 + r() * 2.5)}s" ${at.rep}/>` +
      `<animateTransform attributeName="transform" type="scale" values="1 1;1 -.4;1 1" dur="${f(1.2 + r())}s" additive="sum" ${at.rep}/>` +
      `<use href="#lf" fill="${color.get(l)}" transform="scale(${s})translate(-.5 0)"/></g></g>`;
  }
  const layer = (html: string, k = -1) => ({ html, k, origin: k < 0 ? '' : origin(k) });
  return {
    layers: [
      ...back.map((h, k) => layer(h, k)),
      layer(`<defs><path id="lf" d="M0 0C.3-.36.72-.4 1 0C.72.4.3.36 0 0Z"/></defs><g fill="${bark}">${roots}${limbs.join('')}</g>`),
      ...front.map((h, k) => layer(h, k + SLICES)),
    ],
    fall,
  };
}

const lit2 = (alb: RGB, L: Look, sun: number) => alb.map((v, i) => v * (L.amb[i] * 1.6 + L.sun[i] * 1.2 * sun)) as RGB;

/** Far hills in the haze, stars, and the grass in front: static, redrawn with the hour. */
function land(W: number, H: number, L: Look) {
  const r = seeded(7);
  const ridge = (y0: number, amp: number, k: number) => {
    let d = `M0 ${H}`;
    for (let x = 0; x <= W + 20; x += 20) d += `L${x} ${f(y0 + Math.sin(x / (170 * k)) * amp + Math.sin(x / (61 * k) + 1) * amp * 0.35)}`;
    return d + `L${W + 20} ${H}Z`;
  };
  const far = hex(mix(L.low, mix(L.amb, [0.1, 0.16, 0.2], 0.5), 0.55));
  const near = hex(lit2(rgb('#2a4a2a'), L, 0.55));
  const stars: string[] = ['', '', ''];
  for (let i = 0; i < 150; i++) stars[i % 3] += `<circle cx="${f(r() * W)}" cy="${f(r() * H * 0.72)}" r="${f(0.5 + r() * r() * 1.4)}"/>`;
  let grass = `M0 ${H}`;
  for (let x = -4; x <= W + 8; x += 3 + r() * 4) grass += `L${f(x)} ${f(H * 0.965 + r() * 6)}L${f(x + 2 + r() * 4)} ${f(H * 0.93 - r() * r() * 26)}`;
  return {
    back: `<g fill="#fff" opacity="${f(L.stars)}">${stars.map((s, i) => `<g class="tw-twinkle tw-t${i}">${s}</g>`).join('')}</g><path d="${ridge(H * 0.8, 18, 1.3)}" fill="${far}"/><path d="${ridge(H * 0.88, 12, 0.8)}" fill="${near}"/>`,
    front: `<path d="${grass}L${W + 10} ${H}Z" fill="${hex(lit2(rgb('#2c4a22'), L, 0.4))}"/>`,
  };
}

const SUNS: [string, string][] = [
  ['#fff6d6', '#ffc457'],
  ['#eef4ff', '#8db6ff'],
  ['#ffe6d4', '#ff8a5c'],
];

const hourNow = () => {
  const d = new Date();
  return d.getHours() + d.getMinutes() / 60;
};

export function LoginScene() {
  const sky = useRef<SVGSVGElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [hour, setHour] = useState(hourNow);
  // Drawn to the shape of its own box (height fixed at 1000 units), regrown when the box changes shape.
  const [W, setW] = useState(1600);
  const H = 1000;
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) sky.current?.pauseAnimations();
    const t = setInterval(() => setHour(hourNow()), 60_000);
    const el = host.current!;
    let pend = 0;
    const fit = () => setW(Math.round((1000 * el.clientWidth) / Math.max(1, el.clientHeight)));
    fit();
    const ro = new ResizeObserver(() => {
      clearTimeout(pend);
      pend = window.setTimeout(fit, 150);
    });
    ro.observe(el);
    return () => {
      clearInterval(t);
      clearTimeout(pend);
      ro.disconnect();
    };
  }, []);
  const step = Math.round(hour * 4) / 4;
  const L = useMemo(() => lookAt(step), [step]);
  const tree = useMemo(() => grow(W, H), [W, H]);
  const art = useMemo(() => paint(tree, L, W, H), [tree, L, W, H]);
  const ground = useMemo(() => land(W, H, L), [W, H, L]);
  // The suns weave in and out along the top of the crown.
  const half = Math.min(tree.R * 1.3, W * 0.46);
  const s = half / 43.2;
  const ox = tree.cx;
  const oy = Math.max(tree.cy - tree.R * 0.8, 15 * s + 40);
  const values = ORBIT_PTS.map(([x, y]) => `${f(x * s)},${f(-y * s)}`).join(';');
  const k = L.blaze;
  const box = `0 0 ${W} ${H}`;
  return (
    <div ref={host} class="login-scene" aria-hidden="true">
      <svg ref={sky} viewBox={box} preserveAspectRatio="none">
        <defs>
          <linearGradient id="tw-sky" x2="0" y2="1">
            <stop offset="0" stop-color={hex(L.top)} />
            <stop offset=".62" stop-color={hex(L.mid)} />
            <stop offset=".9" stop-color={hex(L.low)} />
          </linearGradient>
          {SUNS.map(([c, g], i) => (
            <radialGradient id={`tw-sun${i}`} key={i}>
              <stop offset="0" stop-color="#fff" />
              <stop offset=".05" stop-color={c} />
              <stop offset=".18" stop-color={g} stop-opacity=".5" />
              <stop offset=".5" stop-color={g} stop-opacity=".12" />
              <stop offset="1" stop-color={g} stop-opacity="0" />
            </radialGradient>
          ))}
          {SUNS.map(([, g], i) => (
            <radialGradient id={`tw-glow${i}`} key={i}>
              <stop offset="0" stop-color={g} stop-opacity=".7" />
              <stop offset=".4" stop-color={g} stop-opacity=".25" />
              <stop offset="1" stop-color={g} stop-opacity="0" />
            </radialGradient>
          ))}
        </defs>
        <rect width={W} height={H} fill="url(#tw-sky)" />
        <g transform={`translate(${f(ox)} ${f(oy)}) rotate(-10)`}>
          {SUNS.map((_, i) => (
            <g key={i}>
              <animateMotion dur={`${DUR}s`} begin={`${(-DUR * i) / 3}s`} repeatCount="indefinite" values={values} />
              <circle r={f(170 * k)} fill={`url(#tw-sun${i})`} opacity={f(0.35 + 0.65 * k)} />
              <circle r={f(9 * k + 1.5)} fill="#fff" />
            </g>
          ))}
        </g>
        <g dangerouslySetInnerHTML={{ __html: ground.back }} />
      </svg>
      <div class="login-tree">
        {art.layers.map(({ html, k, origin }) => (
          <svg
            viewBox={box}
            preserveAspectRatio="none"
            class={k < 0 ? undefined : 'tw-wind'}
            // Each slice gets its own rhythm, so gusts never move the crown in step.
            style={k < 0 ? undefined : `transform-origin:${origin};animation-name:tw-wind-${k % 3};animation-duration:${f(4.3 + ((k * 7) % 10) * 0.53)}s;animation-delay:${f(-k * 1.7)}s`}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ))}
      </div>
      <svg class="tw-falling" viewBox={box} preserveAspectRatio="none" dangerouslySetInnerHTML={{ __html: art.fall }} />
      {/* The suns' light spilling over the leaves in front of them. */}
      <svg class="login-glow" viewBox={box} preserveAspectRatio="none">
        <g transform={`translate(${f(ox)} ${f(oy)}) rotate(-10)`} opacity={f(0.45 * k)}>
          {SUNS.map((_, i) => (
            <circle key={i} r="230" fill={`url(#tw-glow${i})`}>
              <animateMotion dur={`${DUR}s`} begin={`${(-DUR * i) / 3}s`} repeatCount="indefinite" values={values} />
            </circle>
          ))}
        </g>
      </svg>
      <svg viewBox={box} preserveAspectRatio="none" dangerouslySetInnerHTML={{ __html: ground.front }} />
    </div>
  );
}
