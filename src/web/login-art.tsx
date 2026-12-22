import { useEffect, useRef } from 'preact/hooks';

/** The tree and its three suns above the login form. Loaded on its own, so a signed-in visit never fetches it. */
export function LoginScene() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    void import('./login-scene')
      .then((m) => {
        const c = ref.current;
        if (gone || !c) return;
        stop = m.startScene(c, c.closest<HTMLElement>('.login')!);
        if (stop) c.classList.add('on');
      })
      .catch((e) => console.warn('login scene', e));
    return () => {
      gone = true;
      stop?.();
    };
  }, []);
  return <canvas ref={ref} class="login-scene" aria-hidden="true" />;
}
