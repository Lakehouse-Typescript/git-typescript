import type { Duplex, Platform } from "../platform/types.js";

/**
 * The platform for one piece of work that can be called off. Connections and programs end when the signal fires
 * and no new ones start, so the work fails wherever it waits next, and tidies up as after any failure.
 */
export function stoppable(platform: Platform, signal: AbortSignal): Platform {
  const { network, processes } = platform;
  const go = (): void => signal.throwIfAborted();
  const tied = <T extends Duplex>(d: T): T => {
    const close = (): void => {
      signal.removeEventListener("abort", close);
      d.close();
    };
    if (signal.aborted) close();
    else signal.addEventListener("abort", close);
    return { ...d, close };
  };
  return {
    ...platform,
    ...(network
      ? {
          network: {
            ...network,
            http: (r) => (go(), network.http({ ...r, signal: r.signal ? AbortSignal.any([r.signal, signal]) : signal })),
            ...(network.tcp ? { tcp: async (...a) => (go(), tied(await network.tcp!(...a))) } : {}),
            ...(network.unix ? { unix: async (path) => (go(), tied(await network.unix!(path))) } : {}),
          },
        }
      : {}),
    ...(processes
      ? {
          processes: {
            openPipe: (...a) => (go(), processes.openPipe(...a)),
            runSync: (...a) => (go(), processes.runSync(...a)),
            attach: (...a) => processes.attach(...a),
            spawn(...a) {
              go();
              const child = processes.spawn(...a);
              const stop = (): void => child.kill();
              signal.addEventListener("abort", stop, { once: true });
              const ended = (): void => signal.removeEventListener("abort", stop);
              child.wait().then(ended, ended);
              return child;
            },
          },
        }
      : {}),
  } satisfies Platform;
}
