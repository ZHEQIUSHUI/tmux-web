import { useEffect, useRef, useState } from 'preact/hooks';

// Three equal suns on the Chenciner–Montgomery figure-eight, the one known stable dance of three bodies:
// each follows the same curve a third of a period apart. Points are body positions at equal time steps
// (integrated offline), so the suns speed up through the crossing and linger at the loops as real orbits do.
const ORBIT =
  '0,0;-5,4.5;-10.2,8.6;-15.8,11.8;-21.6,13.8;-27.2,14.3;-32,13.5;-35.9,11.9;-38.8,9.7;-40.9,7.4;-42.2,4.9;-43,2.5;-43.2,0;-43,-2.5;-42.2,-4.9;-40.9,-7.4;-38.8,-9.7;-35.9,-11.9;-32,-13.5;-27.2,-14.3;-21.6,-13.8;-15.8,-11.8;-10.2,-8.6;-5,-4.5;0,0;5,4.5;10.2,8.6;15.8,11.8;21.6,13.8;27.2,14.3;32,13.5;35.9,11.9;38.8,9.7;40.9,7.4;42.2,4.9;43,2.5;43.2,0;43,-2.5;42.2,-4.9;40.9,-7.4;38.8,-9.7;35.9,-11.9;32,-13.5;27.2,-14.3;21.6,-13.8;15.8,-11.8;10.2,-8.6;5,-4.5;0,0';
const TRACE = 'M' + ORBIT.split(';').join('L');
const DUR = 12;
const SUNS = [
  { c: '#fff4c2', g: '#ffc857' },
  { c: '#e8f1ff', g: '#8fb8ff' },
  { c: '#ffe0cc', g: '#ff8a5c' },
];

// The crown, drawn once and reused as the leaves' fill and as the clip for the suns' light on them.
const CROWN = [
  [60, 54, 24],
  [41, 60, 16],
  [79, 60, 16],
  [47, 41, 15],
  [73, 41, 15],
  [60, 31, 15],
  [35, 69, 10],
  [85, 69, 10],
  [60, 68, 18],
];

// Light by the local clock: key moments of the day, blended in between.
// sky top/mid/bottom, leaf highlight, light the suns cast on the leaves (+ strength), star opacity, ground glow.
type Look = [number, string, string, string, string, string, number, number, string];
const DAY: Look[] = [
  [0, '#03050f', '#0b1030', '#1a1836', '#2f7a50', '#c8d8ff', 0.5, 1, '#8fb8ff'],
  [5, '#070b1f', '#1b2150', '#4a2f5c', '#3a8a5a', '#ffd0b0', 0.55, 0.8, '#ff9f7a'],
  [6.5, '#1d2a5e', '#b0577a', '#ffb070', '#7fcf6a', '#ffc27a', 0.8, 0.15, '#ffb070'],
  [9, '#3d7fd0', '#7ab4ea', '#cfe6f5', '#7fe08a', '#fff2c0', 0.6, 0, '#fff0b0'],
  [12, '#2f7fe0', '#6fb6f5', '#d8f0ff', '#9af09a', '#ffffff', 0.55, 0, '#fffbe0'],
  [16, '#3a78c8', '#86b4e0', '#f2dcb0', '#8ad87a', '#fff0b0', 0.6, 0, '#ffe2a0'],
  [18, '#24306a', '#c0567a', '#ff9a50', '#d0b050', '#ffa860', 0.85, 0.2, '#ff8a40'],
  [19.5, '#0c1236', '#2a2a62', '#6a3a62', '#4a8a5a', '#ffc0a0', 0.6, 0.7, '#c07090'],
  [24, '#03050f', '#0b1030', '#1a1836', '#2f7a50', '#c8d8ff', 0.5, 1, '#8fb8ff'],
];
const mix = (a: string, b: string, t: number) =>
  '#' +
  [1, 3, 5]
    .map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t))
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('');
function lookAt(h: number) {
  let i = 0;
  while (DAY[i + 1][0] <= h) i++;
  const a = DAY[i];
  const b = DAY[i + 1];
  const t = (h - a[0]) / (b[0] - a[0]);
  const m = a.map((v, k) => (typeof v === 'number' ? v + ((b[k] as number) - v) * t : mix(v, b[k] as string, t))) as Look;
  // Highlight follows the sun: low in the east at dawn, overhead at noon, west at dusk; at night it sits high.
  const day = h >= 6 && h <= 18.5;
  const sx = day ? 0.2 + ((h - 6) / 12.5) * 0.6 : 0.45;
  const sy = day ? 0.15 + Math.abs(h - 12) / 6 * 0.25 : 0.25;
  return { sky: m.slice(1, 4) as string[], leaf: m[4], lit: m[5], litA: m[6], stars: m[7], glow: m[8], sx, sy };
}
const hourNow = () => {
  const d = new Date();
  return d.getHours() + d.getMinutes() / 60;
};

const move = (i: number) => (
  <animateMotion dur={`${DUR}s`} begin={`${(-DUR * i) / 3}s`} repeatCount="indefinite" values={ORBIT} />
);

export function LoginArt() {
  const ref = useRef<SVGSVGElement>(null);
  const [hour, setHour] = useState(hourNow);
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) ref.current?.pauseAnimations();
    const t = setInterval(() => setHour(hourNow()), 60_000);
    return () => clearInterval(t);
  }, []);
  const L = lookAt(hour);
  return (
    <svg ref={ref} class="login-logo" viewBox="0 0 120 120" role="img" aria-label="tmux-web">
      <defs>
        <clipPath id="tw-tile">
          <rect width="120" height="120" rx="27" />
        </clipPath>
        <linearGradient id="tw-sky" x2="0" y2="1">
          <stop offset="0" stop-color={L.sky[0]} />
          <stop offset=".6" stop-color={L.sky[1]} />
          <stop offset="1" stop-color={L.sky[2]} />
        </linearGradient>
        <radialGradient id="tw-leaf" cx={L.sx} cy={L.sy} r=".8">
          <stop offset="0" stop-color={L.leaf} />
          <stop offset=".55" stop-color="#1f6b42" />
          <stop offset="1" stop-color="#0b2a1c" />
        </radialGradient>
        <linearGradient id="tw-bark" x2="1">
          <stop offset="0" stop-color="#2a1a12" />
          <stop offset=".5" stop-color="#6b4630" />
          <stop offset="1" stop-color="#2a1a12" />
        </linearGradient>
        <radialGradient id="tw-lit">
          <stop offset="0" stop-color={L.lit} stop-opacity={L.litA} />
          <stop offset="1" stop-color={L.lit} stop-opacity="0" />
        </radialGradient>
        {SUNS.map((s, i) => (
          <radialGradient id={`tw-sun${i}`} key={i}>
            <stop offset="0" stop-color="#fff" />
            <stop offset=".18" stop-color={s.c} />
            <stop offset=".45" stop-color={s.g} stop-opacity=".45" />
            <stop offset="1" stop-color={s.g} stop-opacity="0" />
          </radialGradient>
        ))}
        <g id="tw-crown">
          {CROWN.map(([x, y, r]) => (
            <circle cx={x} cy={y} r={r} />
          ))}
        </g>
        <clipPath id="tw-crown-clip">
          <use href="#tw-crown" />
        </clipPath>
      </defs>
      <g clip-path="url(#tw-tile)">
        <rect width="120" height="120" fill="url(#tw-sky)" />
        <g fill="#fff" opacity={L.stars}>
          {[
            [14, 16, 0.8, 3],
            [100, 12, 0.7, 4.2],
            [24, 38, 0.5, 5],
            [106, 34, 0.6, 3.6],
            [88, 22, 0.45, 4.6],
            [10, 52, 0.5, 3.2],
          ].map(([x, y, r, d]) => (
            <circle cx={x} cy={y} r={r}>
              <animate attributeName="opacity" values="1;.2;1" dur={`${d}s`} repeatCount="indefinite" />
            </circle>
          ))}
        </g>
        <path d="M0 104Q60 92 120 104V120H0Z" fill="#081a12" />
        <ellipse cx="60" cy="102" rx="34" ry="4" fill={L.glow} opacity=".1" />
        <path d="M54 104C57 92 57 80 57 64H63C63 80 63 92 66 104Z" fill="url(#tw-bark)" />
        <path d="M58 82 46 70M62 78 75 66M60 70V56" stroke="#4a3022" stroke-width="2.4" stroke-linecap="round" />
        <g>
          <animateTransform attributeName="transform" type="rotate" values="-1.2 60 100;1.2 60 100;-1.2 60 100" dur="7s" repeatCount="indefinite" />
          <use href="#tw-crown" fill="url(#tw-leaf)" />
          <g fill="#0b2a1c" opacity=".45">
            <circle cx="50" cy="74" r="9" />
            <circle cx="72" cy="76" r="8" />
            <circle cx="38" cy="58" r="6" />
            <circle cx="84" cy="56" r="6" />
          </g>
          <g fill="#7ad99a" opacity=".35">
            <circle cx="54" cy="28" r="6" />
            <circle cx="44" cy="38" r="5" />
            <circle cx="66" cy="40" r="7" />
            <circle cx="36" cy="58" r="4" />
          </g>
          <g clip-path="url(#tw-crown-clip)">
            <g transform="translate(60 50) rotate(-14)">
              {SUNS.map((_, i) => (
                <circle r="22" fill="url(#tw-lit)">{move(i)}</circle>
              ))}
            </g>
          </g>
        </g>
        <g transform="translate(60 50) rotate(-14)">
          <path d={TRACE} fill="none" stroke="#cfe0ff" stroke-opacity=".18" stroke-width=".6" stroke-dasharray="1.5 2" />
          {SUNS.map((_, i) => (
            <g>
              {move(i)}
              <circle r="11" fill={`url(#tw-sun${i})`} />
              <circle r="2.2" fill="#fff" />
            </g>
          ))}
        </g>
      </g>
    </svg>
  );
}
