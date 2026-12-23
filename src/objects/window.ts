import type { FileSystem } from "../platform/types.js";
import { alloc, type BStr } from "../util/bytes.js";

const WINDOW = 1 << 20;
const WHOLE = 4 << 20;

/** Random access to a file that may be far larger than we want in memory. */
export class WindowedFile {
  readonly size: number;
  private fd: number;
  private whole: Uint8Array | null = null;
  private readonly windows = new Map<number, Uint8Array>();
  constructor(
    private readonly fs: FileSystem,
    readonly path: BStr,
    private readonly maxWindows = 64,
  ) {
    this.fd = fs.open(path, "r");
    this.size = fs.fstat(this.fd).size;
  }

  private readAt(off: number, len: number): Uint8Array {
    const out = alloc(len);
    let got = 0;
    while (got < len) {
      const n = this.fs.read(this.fd, out, got, len - got, off + got);
      if (n === 0) break;
      got += n;
    }
    return got === len ? out : out.subarray(0, got);
  }

  /** Up to `len` bytes from `off`; shorter only at the end of the file. */
  slice(off: number, len: number): Uint8Array {
    if (off + len > this.size) len = this.size - off;
    if (len <= 0) return new Uint8Array(0);
    if (this.whole) return this.whole.subarray(off, off + len);
    if (this.size <= WHOLE) {
      this.whole = this.readAt(0, this.size);
      return this.whole.subarray(off, off + len);
    }
    const w = Math.floor(off / WINDOW);
    if (Math.floor((off + len - 1) / WINDOW) !== w) {
      if (len > WINDOW) return this.readAt(off, len);
      const a = this.window(w);
      const at = off - w * WINDOW;
      const out = alloc(len);
      out.set(a.subarray(at));
      const rest = len - (a.length - at);
      out.set(this.window(w + 1).subarray(0, rest), a.length - at);
      return out;
    }
    return this.window(w).subarray(off - w * WINDOW, off - w * WINDOW + len);
  }

  private window(w: number): Uint8Array {
    let b = this.windows.get(w);
    if (b) {
      this.windows.delete(w);
      this.windows.set(w, b);
      return b;
    }
    b = this.readAt(w * WINDOW, Math.min(WINDOW, this.size - w * WINDOW));
    this.windows.set(w, b);
    if (this.windows.size > this.maxWindows) this.windows.delete(this.windows.keys().next().value!);
    return b;
  }

  close(): void {
    if (this.fd >= 0) this.fs.close(this.fd);
    this.fd = -1;
    this.windows.clear();
    this.whole = null;
  }
}
