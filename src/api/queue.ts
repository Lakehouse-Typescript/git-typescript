import type { Platform } from "../platform/types.js";
import { unlessStopped } from "../util/until.js";

/** The calls on one repository that would get in each other's way, one after the other. */
class Queue {
  private last: Promise<unknown> = Promise.resolve();
  private length = 0;

  constructor(private readonly empty: () => void) {}

  add<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    this.length++;
    const turn = this.last;
    // One that is called off while it waits gives up its turn.
    const mine = unlessStopped(signal, turn).then(work);
    this.last = Promise.allSettled([turn, mine]).then(() => {
      if (--this.length === 0) this.empty();
    });
    return mine;
  }
}

const queues = new WeakMap<Platform, Map<string, Queue>>();

/** Do something once everything that was asked for before under the same name is done. */
export function inTurn<T>(platform: Platform, name: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let all = queues.get(platform);
  if (!all) queues.set(platform, (all = new Map()));
  const names = all;
  let q = names.get(name);
  if (!q) names.set(name, (q = new Queue(() => void names.delete(name))));
  return q.add(work, signal);
}

/** Whether something under this name is at work. */
export const busy = (platform: Platform, name: string): boolean => queues.get(platform)?.has(name) ?? false;
