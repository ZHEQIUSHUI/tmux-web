import { useEffect, useRef } from 'preact/hooks';
import type { Moment, Scene } from './login-scene';

/** The tree and its three suns above the login form. Loaded on its own, so a signed-in visit never fetches it. */
export function LoginScene({ moment }: { moment: Moment }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const scene = useRef<Scene | null>(null);
  const wanted = useRef(moment);
  useEffect(() => {
    let gone = false;
    void import('./login-scene')
      .then((m) => {
        const c = ref.current;
        if (gone || !c) return;
        scene.current = m.startScene(c, c.closest<HTMLElement>('.login')!, wanted.current);
        if (scene.current) c.classList.add('on');
      })
      .catch((e) => console.warn('login scene', e));
    return () => {
      gone = true;
      scene.current?.stop();
    };
  }, []);
  useEffect(() => {
    if (wanted.current === moment) return;
    wanted.current = moment;
    scene.current?.show(moment);
  }, [moment]);
  return <canvas ref={ref} class="login-scene" aria-hidden="true" />;
}

const SEASONS: [string, Moment['date']][] = [
  ['自动', undefined],
  ['春', [4, 3]],
  ['夏', [7, 15]],
  ['秋', [11, 10]],
  ['冬', [1, 15]],
];
const HOURS: [string, Moment['hour']][] = [
  ['自动', undefined],
  ['日出', 6.6],
  ['正午', 12],
  ['日落', 17.6],
  ['夜晚', 23],
];

/** Two small rows to see the scene in another season or at another hour; 自动 is the real one. */
export function MomentPicker({ moment, onPick }: { moment: Moment; onPick: (m: Moment) => void }) {
  return (
    <div class="login-moment">
      <div role="group" aria-label="季节">
        {SEASONS.map(([name, date]) => (
          <button type="button" key={name} aria-pressed={moment.date === date} onClick={() => onPick({ ...moment, date })}>
            {name}
          </button>
        ))}
      </div>
      <div role="group" aria-label="时间">
        {HOURS.map(([name, hour]) => (
          <button type="button" key={name} aria-pressed={moment.hour === hour} onClick={() => onPick({ ...moment, hour })}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}
