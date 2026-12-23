import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Input } from "../util/io.js";

/** Lines kept for a crash report. */
const RECENT = 100;
/** More than this is never read in one piece. */
const HUGE = 2 ** 31;

/** Reads commands and their data. */
export class CommandStream {
  /** The command being worked on. */
  line = "";
  readonly recent: BStr[] = [];
  private held = false;

  constructor(private readonly input: Input) {}

  /** Go to the next command, skipping comments. False at the end. */
  next(): boolean {
    if (this.held) {
      this.held = false;
      return true;
    }
    for (;;) {
      const line = this.input.readRecord(10);
      if (line === null) {
        this.line = "";
        return false;
      }
      this.recent.push(line);
      if (this.recent.length > RECENT) this.recent.shift();
      this.line = line;
      if (!line.startsWith("#")) return true;
    }
  }

  /** Read the current line once more with the next call. */
  hold(): void {
    this.held = true;
  }

  /** What follows `word` in the current line, or null when the line is about something else. */
  after(word: BStr): BStr | null {
    return this.line.startsWith(word) ? this.line.slice(word.length) : null;
  }

  /** Like `after`, and goes on to the next line when there is something. */
  take(word: BStr): BStr | null {
    const rest = this.after(word);
    if (rest !== null) this.next();
    return rest;
  }

  /** An empty line may end a command. */
  skipBlank(): void {
    this.input.skipByte(10);
  }

  /** The data that the current line announces. */
  data(): Uint8Array {
    const what = this.after("data ");
    if (what === null) throw fatal(`expected 'data n' command, found: ${this.line}`);
    const data = what.startsWith("<<") ? this.until(what.slice(2)) : this.counted(what);
    this.skipBlank();
    return data;
  }

  private until(end: BStr): Uint8Array {
    const lines: BStr[] = [];
    for (;;) {
      const line = this.input.readRecord(10);
      if (line === null) throw fatal(`EOF in data (terminator '${end}' not found)`);
      if (line === end) return unbin(lines.join(""));
      lines.push(line + "\n");
    }
  }

  private counted(what: BStr): Uint8Array {
    const m = /^\s*([+-]?)(\d*)/.exec(what)!;
    let n = BigInt(m[2] || "0");
    if (m[1] === "-") n = BigInt.asUintN(64, -n);
    const data = n > HUGE ? this.input.readAll() : this.input.read(Number(n));
    if (BigInt(data.length) < n) throw fatal(`EOF in data (${n - BigInt(data.length)} bytes remaining)`);
    return data;
  }

  text(): BStr {
    return bin(this.data());
  }
}
