import { useEffect, useRef } from 'preact/hooks';
import type { Moment, Scene } from './login-scene';
import { HOURS, SEASONS } from './moments';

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
        // on a phone a small picture that dissolves on every side, not half a screen of sky
        const phone = matchMedia('(max-width: 760px)').matches;
        scene.current = m.startScene(c, c.closest<HTMLElement>('.login')!, wanted.current, phone ? 'alone' : 'page');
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
