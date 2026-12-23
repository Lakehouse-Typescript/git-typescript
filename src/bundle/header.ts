import type { Context } from "../context.js";
import { hashAlgo, SHA1, type HashAlgo, type Oid } from "../objects/hash.js";
import { isDir, isReg } from "../platform/types.js";
import { parseFilter, type FilterSpec } from "../revision/filter.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { Input } from "../util/io.js";

/** Refs and a pack in one file. */
export interface BundleHeader {
  version: 2 | 3;
  algo: HashAlgo;
  /** What was left out on purpose. */
  filter: FilterSpec | null;
  /** Objects that the pack needs but does not have. */
  needs: Oid[];
  refs: RemoteRef[];
}

const SIGNATURE = /^# v([23]) git bundle$/;

/** An open bundle: its header, and the pack still to be read. */
export class Bundle {
  private constructor(
    readonly header: BundleHeader,
    readonly rest: Input,
    readonly close: () => void,
  ) {}

  /** Open a file, or standard input for "-". */
  static open(ctx: Context, name: BStr): Bundle {
    if (name === "-") return new Bundle(readHeader(ctx.stdin, "<stdin>"), ctx.stdin, () => {});
    const { fs } = ctx;
    let fd: number;
    try {
      fd = fs.open(ctx.abs(name), "r");
    } catch {
      throw failure(`could not open '${name}'`);
    }
    const close = (): void => fs.close(fd);
    try {
      const st = fs.fstat(fd);
      if (isDir(st.mode)) throw unknown(name);
      const input = Input.fromFd(fs, fd);
      return new Bundle(readHeader(input, name), input, close);
    } catch (e) {
      close();
      throw e;
    }
  }
}

/** Whether a file looks like a bundle from the outside. */
export function isBundle(ctx: Context, path: BStr): boolean {
  const { fs } = ctx;
  const st = fs.stat(path);
  if (!st || !isReg(st.mode)) return false;
  const fd = fs.open(path, "r");
  try {
    return SIGNATURE.test(Input.fromFd(fs, fd).readLine() ?? "");
  } finally {
    fs.close(fd);
  }
}

const failure = (text: BStr): GitError => new GitError("INVALID_ARGUMENT", text, { exitCode: 1 });
export const noBundle = (name: BStr): BStr => `'${name}' does not look like a v2 or v3 bundle file`;
const unknown = (name: BStr): GitError => failure(noBundle(name));

function readHeader(input: Input, name: BStr): BundleHeader {
  const m = SIGNATURE.exec(input.readLine() ?? "");
  if (!m) throw unknown(name);
  const h: BundleHeader = { version: m[1] === "2" ? 2 : 3, algo: SHA1, filter: null, needs: [], refs: [] };
  for (;;) {
    const line = input.readLine();
    if (line === null || line === "") return h;
    if (h.version === 3 && line[0] === "@") {
      capability(h, line.slice(1));
      continue;
    }
    const need = line[0] === "-";
    const from = need ? 1 : 0;
    const oid = line.slice(from, from + h.algo.hexsz);
    const rest = line.slice(from + h.algo.hexsz);
    if (oid.length !== h.algo.hexsz || !/^[0-9a-f]+$/.test(oid) || (rest !== "" ? !/^[ \t]/.test(rest) : !need)) throw failure(`unrecognized header: ${line} (${line.length})`);
    if (need) h.needs.push(oid);
    else h.refs.push({ oid, name: rest.slice(1) });
  }
}

function capability(h: BundleHeader, text: BStr): void {
  if (text.startsWith("object-format=")) {
    const algo = hashAlgo(text.slice(14));
    if (!algo) throw failure(`unrecognized bundle hash algorithm: ${text.slice(14)}`);
    h.algo = algo;
  } else if (text.startsWith("filter=")) h.filter = parseFilter(text.slice(7));
  else throw failure(`unknown capability '${text}'`);
}
