/** Long work, done in small steps so that something else can happen between two of them. */
export type Steps<T = void> = Generator<void, T>;

/** All of it in one go. */
export function finish<T>(work: Steps<T>): T {
  for (;;) {
    const r = work.next();
    if (r.done) return r.value;
  }
}
