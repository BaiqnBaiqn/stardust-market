/**
 * Runs `fn` repeatedly with `ms` between the end of one run and the start of the next, so runs
 * never overlap. `fn` may return a number of milliseconds to wait instead. Errors are passed to
 * `onError` and the loop carries on. The returned function stops the loop and resolves once any
 * run that was under way has finished.
 */
export function every(
  name: string,
  ms: number,
  fn: () => Promise<number | void>,
  onError: (name: string, err: unknown) => Promise<void> | void,
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  const run = async () => {
    if (stopped) return;
    let wait = ms;
    try {
      const requested = await fn();
      if (typeof requested === 'number' && requested > 0) wait = requested;
    } catch (err) {
      try {
        await onError(name, err);
      } catch (inner) {
        console.error(`[loop:${name}] error handler failed`, inner);
      }
    }
    if (!stopped) timer = setTimeout(tick, wait);
  };
  const tick = () => {
    running = run();
  };
  timer = setTimeout(tick, 0);
  // Stopping waits for a run that is under way: a run may be half-way through an irreversible
  // step, and the process must not exit under it.
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await running;
  };
}
