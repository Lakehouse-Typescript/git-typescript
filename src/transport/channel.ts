import type { Context } from "../context.js";
import type { ByteSink } from "../platform/types.js";
import { inputSource } from "../server/wire.js";
import type { Link } from "./connect.js";
import { MAX_DATA, PacketReader, PacketWriter, type PacketTrace } from "./pktline.js";

/** Requests and answers in packets, over whatever connects us with the server. */
export interface Channel {
  /** The server remembers nothing from one request to the next. */
  readonly stateless: boolean;
  /** Where the answer to the last request is read from. */
  readonly reader: PacketReader;
  send(request: Uint8Array): Promise<void>;
  /** For a request that is written piece by piece and complete once this ends. */
  open(): Promise<ByteSink>;
  /** There will be no more requests. */
  finish(): Promise<void>;
  /** Hang up; returns the status of the program at the other end, if there is one. */
  close(): Promise<number>;
}

export class LinkChannel implements Channel {
  readonly stateless = false;
  readonly reader: PacketReader;
  private readonly sink: ByteSink;
  constructor(
    private readonly link: Link,
    trace: PacketTrace | null,
  ) {
    this.reader = new PacketReader(link.source, trace);
    this.sink = link.sink;
  }
  async send(request: Uint8Array): Promise<void> {
    try {
      await this.sink.write(request);
    } catch (e) {
      // The server may have had a reason to go, and then it has said so.
      if ((e as { code?: string }).code !== "EPIPE") throw e;
    }
  }
  open(): Promise<ByteSink> {
    return Promise.resolve({ write: (data) => this.send(data), end: () => Promise.resolve() });
  }
  async finish(): Promise<void> {
    await this.sink.end().catch(() => {});
  }
  close(): Promise<number> {
    return this.link.close();
  }
}

/** Requests on standard output, cut into packets and ended by a flush packet, for a program that sends them on. */
export class StdioChannel implements Channel {
  readonly stateless = true;
  readonly reader: PacketReader;
  constructor(
    private readonly ctx: Context,
    trace: PacketTrace | null,
  ) {
    this.reader = new PacketReader(inputSource(ctx.stdin), trace);
  }
  send(request: Uint8Array): Promise<void> {
    const w = new PacketWriter();
    for (let at = 0; at < request.length; at += MAX_DATA) w.data(request.subarray(at, at + MAX_DATA));
    this.ctx.stdout.write(w.flush().take());
    this.ctx.stdout.flush();
    return Promise.resolve();
  }
  open(): Promise<ByteSink> {
    const { stdout } = this.ctx;
    return Promise.resolve({
      write: (data) => {
        const w = new PacketWriter();
        for (let at = 0; at < data.length; at += MAX_DATA) w.data(data.subarray(at, at + MAX_DATA));
        stdout.write(w.take());
        return Promise.resolve();
      },
      end: () => {
        stdout.write(new PacketWriter().flush().take());
        stdout.flush();
        return Promise.resolve();
      },
    });
  }
  finish(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<number> {
    return Promise.resolve(0);
  }
}
