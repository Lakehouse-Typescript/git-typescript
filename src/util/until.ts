/**
 * What `work` gives, or a rejection with the reason of the signal when that fires first. A connection or the like
 * that arrives too late goes to `late`.
 */
export function unlessStopped<T>(signal: AbortSignal | undefined, work: Promise<T>, late?: (v: T) => void): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    let over = false;
    const settle = (f: () => void): void => {
      if (over) return;
      over = true;
      signal.removeEventListener("abort", stop);
      f();
    };
    const stop = (): void => settle(() => reject(signal.reason as Error));
    work.then((v) => (over ? late?.(v) : settle(() => resolve(v))), (e: unknown) => settle(() => reject(e as Error)));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop);
  });
}

/** Wait so many milliseconds. Nothing keeps the program alive once the signal has fired. */
export async function pause(time: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await unlessStopped(signal, new Promise<void>((resolve) => (timer = setTimeout(resolve, time))));
  } finally {
    clearTimeout(timer);
  }
}
