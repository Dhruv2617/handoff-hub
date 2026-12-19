/**
 * Run `fn` now and then every `ms` while the tab is visible. A hidden tab does
 * not poll (a forgotten tab used to cost thousands of relay requests a day);
 * it catches up the moment the tab is shown again. Returns a stop function.
 */
export function startPolling(fn: () => void, ms: number): () => void {
  const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
  let timer: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    if (timer === undefined) timer = setInterval(fn, ms);
  };
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const onVisibility = () => {
    if (visible()) {
      fn();
      start();
    } else {
      stop();
    }
  };
  fn();
  if (visible()) start();
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  return () => {
    stop();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  };
}
