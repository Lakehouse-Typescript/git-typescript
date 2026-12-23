import type { Context } from "../context.js";
import type { ByteSink, ByteSource } from "../platform/types.js";
import { GitError } from "../util/errors.js";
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

/** Give up on a client that says nothing for so many seconds; 0 waits for ever. */
export function limited(source: ByteSource, seconds: number): ByteSource {
  if (seconds <= 0) return source;
  return {
    read: () => {
      const next = source.read();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new TimedOut("PROTOCOL_ERROR", "the client took too long"));
          source.close();
        }, seconds * 1000);
        next.then(resolve, reject).finally(() => clearTimeout(timer));
      });
    },
    close: () => source.close(),
  };
}
export class TimedOut extends GitError {}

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
  let turn = Promise.resolve();
  return {
    source,
    write: (data) => void queue.push(data),
    flush: () => {
      const q = queue;
      queue = [];
      return (turn = turn.then(async () => {
        for (const part of q) await sink.write(part);
      }));
    },
  };
}
