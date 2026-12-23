import type { Context } from "../context.js";
import type { ByteSink, ByteSource } from "../platform/types.js";
import type { Input } from "../util/io.js";

/** The two directions a server program talks over. */
export interface Wire {
  readonly source: ByteSource;
  /** Written at once or queued; `flush` waits until everything has gone out. */
  write(data: Uint8Array): void;
  flush(): Promise<void>;
}

export function inputSource(input: Input): ByteSource {
  return {
    read: () => {
      const b = input.readSome();
      return Promise.resolve(b.length ? b : null);
    },
    close() {},
  };
}

/** Standard input and output of the running command. */
export function stdioWire(ctx: Context): Wire {
  return {
    source: inputSource(ctx.stdin),
    write: (data) => ctx.stdout.write(data),
    flush: () => {
      ctx.stdout.flush();
      return Promise.resolve();
    },
  };
}

export function streamWire(source: ByteSource, sink: ByteSink): Wire {
  let queue: Uint8Array[] = [];
  return {
    source,
    write: (data) => void queue.push(data),
    flush: async () => {
      const q = queue;
      queue = [];
      for (const part of q) await sink.write(part);
    },
  };
}
