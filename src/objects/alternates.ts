import type { FileSystem } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { readText } from "../util/fsutil.js";
import { basename, dirname, isAbs, join } from "../util/paths.js";
import { unquoteC } from "../util/quote.js";

const MAX_DEPTH = 5;

/** Paths in a list of other object directories; entries may be quoted, and those starting with "#" are comments. */
export function* alternateEntries(text: BStr, separator: string): Generator<BStr> {
  for (let i = 0; i < text.length; ) {
    const q = text[i] === "#" ? null : unquoteC(text, i);
    let end = text.indexOf(separator, i);
    if (end < 0) end = text.length;
    if (q && (q.end === text.length || text[q.end] === separator)) {
      if (q.value !== "") yield q.value;
      end = q.end;
    } else if (end > i && text[i] !== "#") yield text.slice(i, end);
    i = end + 1;
  }
}

/** Like realpath, but the last part need not exist. Null when more than that is missing. */
function resolved(fs: FileSystem, path: BStr): BStr | null {
  try {
    return fs.realpath(path);
  } catch {
    const last = basename(path);
    if (last === "" || last === "." || last === "..") return null;
    try {
      return join(fs.realpath(dirname(path)), last);
    } catch {
      return null;
    }
  }
}

export interface AlternateSources {
  own: BStr;
  /** Entries from the environment, relative to `cwd`. */
  extra: readonly BStr[];
  cwd: BStr;
}

/** All directories objects are borrowed from, those that alternates themselves borrow from included. */
export function findAlternates(fs: FileSystem, from: AlternateSources, error: (msg: string) => void): BStr[] {
  const out: BStr[] = [];
  const seen = new Set([resolved(fs, from.own) ?? from.own]);
  const place = (typed: BStr, base: BStr | null): BStr | null => {
    const full = isAbs(typed) || base === null ? typed : `${base}/${typed}`;
    const dir = resolved(fs, isAbs(full) ? full : join(from.cwd, full));
    if (dir === null) error(`unable to normalize alternate object path: ${full}`);
    return dir;
  };
  const add = (dir: BStr | null, depth: number): void => {
    if (dir === null) return;
    const st = dir === "/" ? null : fs.stat(dir);
    if (!st || (st.mode & 0o170000) !== 0o040000) {
      error(`object directory ${dir === "/" ? "" : dir} does not exist; check .git/objects/info/alternates`);
      return;
    }
    if (seen.has(dir)) return;
    seen.add(dir);
    out.push(dir);
    follow(dir, depth + 1);
  };
  const follow = (dir: BStr, depth: number): void => {
    const text = readText(fs, `${dir}/info/alternates`);
    if (!text) return;
    const places = [...alternateEntries(text, "\n")].map((e) => place(e, dir)).filter((d) => d !== null);
    if (depth > MAX_DEPTH && places.length > 0) error(`${dir}: ignoring alternate object stores, nesting too deep`);
    else for (const d of places) add(d, depth);
  };
  for (const e of from.extra) add(place(e, null), 0);
  follow(from.own, 0);
  return out;
}
