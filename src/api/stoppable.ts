import type { ByteSource, Duplex, Listener, Platform } from "../platform/types.js";
import { unlessStopped } from "../util/until.js";

/**
 * The platform for one piece of work that can be called off. Connections and programs end when the signal fires
 * and no new ones start, so the work fails wherever it waits next, and tidies up as after any failure.
 */
export function stoppable(platform: Platform, signal: AbortSignal): Platform {
  const { network, processes } = platform;
  const go = (): void => signal.throwIfAborted();
  /** Call `end` when the signal fires. Returns how to forget about that. */
  const tie = (end: () => void): (() => void) => {
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
    return () => signal.removeEventListener("abort", end);
  };
  const tied = <T extends Duplex | Listener>(d: T): T => {
    const loose = tie(() => d.close());
    return { ...d, close: () => (loose(), d.close()) };
  };
  const join = async <T extends Duplex | Listener>(open: () => Promise<T>): Promise<T> => {
    go();
    return tied(await unlessStopped(signal, open(), (late) => late.close()));
  };
  return {
    ...platform,
    stop: signal,
    ...(network
      ? {
          network: {
            ...network,
            http: (r) => (go(), unlessStopped(signal, network.http({ ...r, signal: r.signal ? AbortSignal.any([r.signal, signal]) : signal }))),
            ...(network.tcp ? { tcp: (...a) => join(() => network.tcp!(...a)) } : {}),
            ...(network.unix ? { unix: (path) => join(() => network.unix!(path)) } : {}),
            ...(network.resolve ? { resolve: (host) => unlessStopped(signal, network.resolve!(host)) } : {}),
            ...(network.listen ? { listen: (where, hear) => join(() => network.listen!(where, (c) => hear(tied(c)))) } : {}),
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
              // One that was sent into the background is on its own.
              if (a[1].detached) return child;
              const loose = tie(() => {
                child.kill();
                // Programs that it started may keep the other ends open.
                const pipes: (ByteSource | null)[] = [child.stdout, child.stderr, ...child.extra];
                for (const p of pipes) p?.close();
                void child.stdin?.end().catch(() => {});
              });
              child.wait().then(loose, loose);
              return child;
            },
          },
        }
      : {}),
  } satisfies Platform;
}
