import type { FileSystem } from "../platform/types.js";
import { bin, concat, unbin, type BStr } from "./bytes.js";
import { ExitError, isErrno } from "./errors.js";

/** Writing to a closed pipe ends a command the way SIGPIPE would. */
export class PipeClosed extends ExitError {
  constructor() {
    super(141);
  }
}

export interface Output {
  write(data: BStr | Uint8Array): void;
  flush(): void;
  /** Wait until the reader has taken what was written; missing when writing itself waits. */
  settle?(): Promise<void> | undefined;
  readonly isTTY: boolean;
  /** Whether a pager stands between us and the terminal. */
  readonly paged?: boolean;
  /** Descriptor to hand to child processes, when there is one. */
  readonly fd: number | null;
}

export class FdOutput implements Output {
  private parts: BStr[] = [];
  private size = 0;
  constructor(
    private readonly fs: FileSystem,
    readonly fd: number,
    readonly isTTY: boolean,
    /** Written straight away, like stderr. */
    private readonly unbuffered = false,
  ) {}
  write(data: BStr | Uint8Array): void {
    if (data.length === 0) return;
    if (typeof data !== "string") {
      if (data.length < 8192) data = bin(data);
      else {
        this.flush();
        this.put(data);
        return;
      }
    }
    this.parts.push(data);
    this.size += data.length;
    if (this.unbuffered || this.size > 65536) this.flush();
  }
  flush(): void {
    if (this.size === 0) return;
    const b = unbin(this.parts.join(""));
    this.parts = [];
    this.size = 0;
    this.put(b);
  }
  private put(b: Uint8Array): void {
    try {
      this.fs.write(this.fd, b);
    } catch (e) {
      if (isErrno(e, "EPIPE")) throw new PipeClosed();
      throw e;
    }
  }
}

/** Collects output in memory. */
export class MemoryOutput implements Output {
  private parts: Uint8Array[] = [];
  readonly isTTY = false;
  readonly fd = null;
  write(data: BStr | Uint8Array): void {
    this.parts.push(typeof data === "string" ? unbin(data) : data.slice());
  }
  flush(): void {}
  bytes(): Uint8Array {
    return concat(this.parts);
  }
  text(): BStr {
    return bin(this.bytes());
  }
  clear(): void {
    this.parts = [];
  }
}

/** Buffered synchronous reader over a pull function. */
export class Input {
  private buf: Uint8Array = new Uint8Array(0);
  private at = 0;
  private eof = false;
  constructor(
    private readonly pull: (buf: Uint8Array) => number,
    readonly isTTY = false,
    readonly fd: number | null = null,
  ) {}

  static fromFd(fs: FileSystem, fd: number, isTTY = false): Input {
    return new Input(
      (b) => {
        try {
          return fs.read(fd, b, 0, b.length, null);
        } catch (e) {
          if (isErrno(e, "EOF")) return 0;
          throw e;
        }
      },
      isTTY,
      fd,
    );
  }
  static fromBytes(data: Uint8Array): Input {
    let at = 0;
    return new Input((b) => {
      const n = Math.min(b.length, data.length - at);
      b.set(data.subarray(at, at + n));
      at += n;
      return n;
    });
  }

  private fill(want: number): boolean {
    while (!this.eof && this.buf.length - this.at < want) {
      const have = this.buf.length - this.at;
      const next = new Uint8Array(have + Math.max(65536, want - have));
      next.set(this.buf.subarray(this.at));
      const n = this.pull(next.subarray(have));
      if (n === 0) this.eof = true;
      this.buf = next.subarray(0, have + n);
      this.at = 0;
    }
    return this.buf.length - this.at >= want;
  }

  /** Exactly `n` bytes, or fewer at the end. A view that later reads leave alone. */
  read(n: number): Uint8Array {
    this.fill(n);
    const out = this.buf.subarray(this.at, Math.min(this.buf.length, this.at + n));
    this.at += out.length;
    return out;
  }
  /** What was read from the source already without being asked for. */
  ahead(): Uint8Array {
    const out = this.buf.subarray(this.at);
    this.at = this.buf.length;
    return out;
  }
  /** Whatever is available, at least one byte unless at the end. */
  readSome(): Uint8Array {
    this.fill(1);
    const out = this.buf.subarray(this.at);
    this.at = this.buf.length;
    return out;
  }
  readAll(): Uint8Array {
    const parts: Uint8Array[] = [];
    for (;;) {
      const p = this.readSome();
      if (p.length === 0) break;
      parts.push(p.slice());
    }
    return parts.length ? concat(parts) : new Uint8Array(0);
  }
  /** Next record, without its terminator unless `keepEnd`, or null at the end. One of `limit` bytes or more may come in parts. */
  readRecord(term: number, keepEnd = false, limit = Infinity): BStr | null {
    let from = this.at;
    for (;;) {
      const i = this.buf.indexOf(term, from);
      if (i >= 0) {
        const s = bin(this.buf, this.at, keepEnd ? i + 1 : i);
        this.at = i + 1;
        return s;
      }
      const seen = this.buf.length - this.at;
      if (seen >= limit || !this.fill(seen + 1)) {
        if (seen === 0) return null;
        const s = bin(this.buf, this.at, this.buf.length);
        this.at = this.buf.length;
        return s;
      }
      from = this.at + seen;
    }
  }
  readLine(limit = Infinity): BStr | null {
    return this.readRecord(10, false, limit);
  }
  /** A complete line, or null. Nothing after it is taken, so that other programs find the rest. */
  readLineAlone(): BStr | null {
    let line = "";
    const c = new Uint8Array(1);
    for (;;) {
      if (this.at < this.buf.length) c[0] = this.buf[this.at++]!;
      else if (this.pull(c) === 0) return null;
      if (c[0] === 10) return line;
      line += String.fromCharCode(c[0]!);
    }
  }
  /** Records up to the end, split on NUL or newline. */
  *records(nul = false): Generator<BStr> {
    for (;;) {
      const r = this.readRecord(nul ? 0 : 10);
      if (r === null) return;
      yield r;
    }
  }
  atEof(): boolean {
    return !this.fill(1);
  }
  /** Whether the next record is here already, so that reading it cannot block. */
  hasRecord(term: number): boolean {
    return this.buf.indexOf(term, this.at) >= 0;
  }
  /** Leave out the next byte if it is this one. */
  skipByte(c: number): void {
    if (this.fill(1) && this.buf[this.at] === c) this.at++;
  }
}
