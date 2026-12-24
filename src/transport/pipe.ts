import type { ByteSink, ByteSource } from "../platform/types.js";

/** Writing waits when so much has not been read yet. */
const FULL = 1 << 20;

/** Hands what one part of the program writes to another that reads it. */
export class Pipe implements ByteSource, ByteSink {
  private readonly parts: Uint8Array[] = [];
  private size = 0;
  private ended = false;
  private dropped = false;
  private broken: Error | null = null;
  private readonly waiting: (() => void)[] = [];
  private wake: (() => void) | null = null;

  constructor(
    first: readonly Uint8Array[] = [],
    private readonly onClose?: () => void,
  ) {
    for (const p of first) this.put(p);
  }

  private put(data: Uint8Array): void {
    this.parts.push(data);
    this.size += data.length;
    this.wake?.();
  }
  write(data: Uint8Array): Promise<void> {
    if (this.dropped) return Promise.resolve();
    this.put(data.slice());
    return this.size < FULL ? Promise.resolve() : new Promise((resolve) => this.waiting.push(resolve));
  }
  end(): Promise<void> {
    this.ended = true;
    this.wake?.();
    return Promise.resolve();
  }

  /** Whoever reads gets this error after what was written. */
  fail(e: Error): void {
    this.broken = e;
    this.wake?.();
  }

  async read(): Promise<Uint8Array | null> {
    for (;;) {
      const next = this.parts.shift();
      if (next) {
        this.size -= next.length;
        if (this.size < FULL) this.release();
        return next;
      }
      if (this.broken) throw this.broken;
      if (this.ended) return null;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
  /** Whether the reader has gone. */
  get closed(): boolean {
    return this.dropped;
  }
  /** Nobody is going to read any more. */
  close(): void {
    const early = !this.dropped && !this.ended;
    this.dropped = true;
    this.release();
    if (early) this.onClose?.();
  }
  private release(): void {
    for (const f of this.waiting.splice(0)) f();
  }
}
