import type { Zlib } from "../types.js";
import { zlibHeader } from "./deflate.js";
import { adler32 } from "./inflate.js";

/** Makes a zlib stream of data that arrives in pieces, best not too small ones. */
export class StreamDeflate {
  private adler = 1;

  constructor(
    private readonly zlib: Zlib,
    private readonly level: number,
    private readonly emit: (data: Uint8Array) => void,
  ) {
    emit(zlibHeader(level));
  }

  push(data: Uint8Array, last: boolean): void {
    this.adler = adler32(data, this.adler);
    this.emit(this.zlib.deflatePart(data, this.level, last));
    const a = this.adler;
    if (last) this.emit(new Uint8Array([a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255]));
  }
}
