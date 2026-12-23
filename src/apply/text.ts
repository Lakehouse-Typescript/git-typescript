import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

/** A patch that cannot be understood or used. */
export class PatchError extends GitError {
  constructor(message: string) {
    super("PATCH_REJECTED", message);
  }
}

/** The input, line by line. */
export class PatchText {
  number = 1;
  private at = 0;
  private end: number;

  constructor(
    /** What messages call it. */
    readonly name: BStr,
    private readonly text: BStr,
  ) {
    this.end = this.lineEnd(0);
  }

  private lineEnd(from: number): number {
    const n = this.text.indexOf("\n", from);
    return n < 0 ? this.text.length : n;
  }

  get done(): boolean {
    return this.at >= this.text.length;
  }
  get position(): number {
    return this.at;
  }
  since(position: number): BStr {
    return this.text.slice(position, this.at);
  }
  /** Whether the current line has its newline. */
  get whole(): boolean {
    return this.end < this.text.length;
  }
  /** The current line without its newline. */
  current(): BStr {
    return this.text.slice(this.at, this.end);
  }
  startsWith(s: BStr): boolean {
    return this.text.startsWith(s, this.at);
  }
  /** Position of a line further on, for looking ahead. */
  following(n: number): number {
    let at = this.at;
    for (; n > 0 && at < this.text.length; n--) at = this.lineEnd(at) + 1;
    return at;
  }
  startsWithAt(at: number, s: BStr): boolean {
    return this.text.startsWith(s, at);
  }
  charAt(at: number): string {
    return this.text.charAt(at);
  }
  /** The line at a position, with its newline. */
  lineAt(at: number): BStr {
    return this.text.slice(at, this.lineEnd(at) + 1);
  }
  next(): void {
    this.at = this.end + 1;
    this.number++;
    this.end = this.lineEnd(this.at);
  }
  where(): string {
    return `${this.name}:${this.number}`;
  }
  /** All that follows, from a place in the current line. */
  rest(column: number): BStr {
    return this.text.slice(this.at + column);
  }
}
