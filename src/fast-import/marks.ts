import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import { bin, isHex, unbin, type BStr } from "../util/bytes.js";
import { fatal, isErrno, isMissing, strerror } from "../util/errors.js";
import { mkdirs } from "../util/fsutil.js";
import { dirname } from "../util/paths.js";

const LARGEST = (1n << 64n) - 1n;

/** The number at the start of a text, which may have a sign and is kept within 64 bits, and what follows. Null without digits. */
export function markNumber(text: BStr): { mark: BStr | null; rest: BStr } {
  const m = /^[\t-\r ]*([+-]?)(\d+)/.exec(text);
  if (!m) return { mark: null, rest: text };
  const n = BigInt(m[2]!);
  const mark = n > LARGEST ? LARGEST : m[1] === "-" ? BigInt.asUintN(64, -n) : n;
  return { mark: String(mark), rest: text.slice(m[0].length) };
}

/** Names for objects that a stream gives itself. */
export class Marks {
  private readonly map = new Map<BStr, Oid>();

  set(mark: BStr, oid: Oid): void {
    if (mark !== "0") this.map.set(mark, oid);
  }
  find(mark: BStr): Oid | null {
    return this.map.get(mark) ?? null;
  }
  get size(): number {
    return this.map.size;
  }

  /** "Mark object" lines in the order of the numbers. */
  text(): BStr {
    const rows = [...this.map].sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1));
    return rows.map(([mark, oid]) => `:${mark} ${oid}\n`).join("");
  }

  /** Slots a table takes that grows a thousandfold when a number does not fit. */
  get capacity(): number {
    let cap = 1024;
    for (const mark of this.map.keys()) while (Number(mark) >= cap) cap *= 1024;
    return cap;
  }
}

export interface MarksFile {
  /** Absolute path. */
  path: BStr;
  /** What to call it in messages. */
  shown: BStr;
  /** It may be missing. */
  optional?: boolean;
}

/** Entries of a marks file. Object names may be those of another repository. */
export function* readMarks(ctx: Context, file: MarksFile): Generator<{ mark: BStr; oid: Oid; line: BStr }> {
  let text: BStr;
  try {
    text = bin(ctx.fs.readFile(file.path));
  } catch (e) {
    if (file.optional && isMissing(e)) return;
    throw fatal(`cannot read '${file.shown}': ${strerror(e)}`);
  }
  for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const m = /^:(\d+) ([0-9a-f]+)\n$/.exec(line);
    if (!m || (m[2]!.length !== 40 && m[2]!.length !== 64) || !isHex(m[2]!)) throw fatal(`corrupt mark line: ${line}`);
    yield { mark: markNumber(m[1]!).mark!, oid: m[2]!, line };
  }
}

/** Replace a marks file. Returns what went wrong, if anything. */
export function writeMarks(ctx: Context, { path, shown }: MarksFile, marks: Marks): string | null {
  const lock = path + ".lock";
  const { fs } = ctx;
  try {
    mkdirs(fs, dirname(path));
  } catch (e) {
    return `unable to create leading directories of ${shown}: ${strerror(e)}`;
  }
  try {
    fs.writeFile(lock, unbin(marks.text()), { flag: "wx" });
  } catch (e) {
    return `unable to write marks file ${shown}: ${isErrno(e, "EEXIST") ? "File exists" : strerror(e)}`;
  }
  try {
    fs.rename(lock, path);
  } catch (e) {
    fs.unlink(lock);
    return `unable to write file ${shown}: ${strerror(e)}`;
  }
  return null;
}
