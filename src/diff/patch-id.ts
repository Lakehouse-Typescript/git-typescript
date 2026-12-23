import type { HashAlgo, Oid } from "../objects/hash.js";
import { modeStr } from "../objects/tree.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import { bin, fromHex, toHex, unbin, type BStr } from "../util/bytes.js";
import { diffTrees } from "./compare.js";
import { sideBytes } from "./content.js";
import { diffcore, type DiffContext } from "./diffcore.js";
import { DriverSet } from "./driver.js";
import { DiffOptions } from "./options.js";
import { compareText, hunksOf } from "./text.js";
import type { DiffPair, DiffSide } from "./types.js";

/** Names for changes that stay the same when lines move. */

export type PatchIdKind = "unstable" | "stable" | "verbatim";

const squeezed = (line: BStr): BStr => line.replace(/[ \t\n\r\f\v]+/g, "");
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))?/;

/** Adds up hashes of the parts of one patch. */
class Digest {
  private text: BStr[] = [];
  private readonly sum: number[];
  constructor(
    private readonly ctx: Context,
    private readonly algo: HashAlgo,
  ) {
    this.sum = new Array<number>(algo.rawsz).fill(0);
  }
  add(text: BStr): void {
    this.text.push(text);
  }
  /** Numbers with the lowest byte first, so that the order of the parts does not matter. */
  flush(): void {
    let carry = 0;
    fromHex(this.ctx.platform.hash(this.algo.name, unbin(this.text.join("")))).forEach((b, i) => {
      carry += this.sum[i]! + b;
      this.sum[i] = carry & 255;
      carry >>= 8;
    });
    this.text = [];
  }
  finish(): Oid {
    this.flush();
    return this.total();
  }
  total(): Oid {
    return toHex(Uint8Array.from(this.sum));
  }
}

/** Reads patches one after the other. */
export function* patchIds(ctx: Context, algo: HashAlgo, lines: Iterable<BStr>, kind: PatchIdKind): Generator<{ id: Oid; commit: Oid }> {
  const stable = kind !== "unstable";
  const verbatim = kind === "verbatim";
  const name = new RegExp(`^(?:commit |From )?([0-9a-f]{${algo.hexsz}})`);
  const fresh = (): Digest => new Digest(ctx, algo);
  let commit = algo.nullOid;
  let digest = fresh();
  let inside = false;
  /** Lines of the hunk still to come; -1 in the lines before the first hunk. */
  let before = -1;
  let after = -1;
  let binary = false;
  let blobs: [BStr, BStr] = ["", ""];
  const end = (next: Oid): { id: Oid; commit: Oid } | null => {
    const done = inside ? { id: digest.finish(), commit } : null;
    commit = next;
    digest = fresh();
    inside = binary = false;
    before = after = -1;
    return done;
  };
  for (const line of lines) {
    const named = name.exec(line);
    if (named) {
      const done = end(named[1]!);
      if (done) yield done;
      continue;
    }
    if (line.startsWith("\\ ") && line.length > 12) {
      if (verbatim) digest.add(line);
      continue;
    }
    if (!inside && !line.startsWith("diff ")) continue;
    if (binary) {
      // The first line of the file after a binary one is not counted.
      binary = !line.startsWith("diff ");
      continue;
    }
    if (before === -1) {
      if (line.startsWith("GIT binary patch") || line.startsWith("Binary files")) {
        binary = true;
        digest.add(blobs[0] + blobs[1]);
        if (stable) digest.flush();
        continue;
      }
      if (line.startsWith("index ")) {
        const m = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(line);
        blobs = [m?.[1] ?? "", m?.[2] ?? ""];
        continue;
      }
      if (line.startsWith("--- ")) before = after = 1;
      else if (!/^[A-Za-z]/.test(line)) {
        const done = end(algo.nullOid);
        if (done) yield done;
        continue;
      }
    }
    if (before === 0 && after === 0) {
      const m = HUNK.exec(line);
      if (m) {
        before = Number(m[1] ?? 1);
        after = Number(m[2] ?? 1);
        continue;
      }
      if (!line.startsWith("diff ")) {
        const done = end(algo.nullOid);
        if (done) yield done;
        continue;
      }
      if (stable) digest.flush();
      before = after = -1;
    }
    if (line[0] === "-" || line[0] === " ") before--;
    if (line[0] === "+" || line[0] === " ") after--;
    inside = true;
    digest.add(verbatim ? line : squeezed(line));
  }
  const last = end(algo.nullOid);
  if (last) yield last;
}

/** The stable id of what a commit changes. Unlike the text of a patch it does not tell how similar renamed files are. */
export function commitPatchId(repo: Repository, oid: Oid): Oid {
  const opts = new DiffOptions(repo);
  opts.loadUiConfig(repo.config);
  Object.assign(opts, new DiffOptions(repo), { detectRename: opts.detectRename, recursive: true });
  const { tree, parents } = repo.node(oid);
  const cx: DiffContext = { wt: null };
  const digest = new Digest(repo.ctx, repo.algo);
  for (const p of diffcore(diffTrees(repo, parents.length ? repo.node(parents[0]!).tree : null, tree, opts), opts, cx)) {
    digest.add(pairText(repo, p, opts, cx));
    digest.flush();
  }
  return digest.total();
}

function pairText(repo: Repository, { one, two }: DiffPair, opts: DiffOptions, cx: DiffContext): BStr {
  const drivers = DriverSet.of(repo, cx);
  const from = squeezed(one.path);
  const to = squeezed(two.path);
  let text = `diff--gita/${from}b/${to}`;
  if (!one.mode) text += `newfilemode${modeStr(two.mode)}`;
  else if (!two.mode) text += `deletedfilemode${modeStr(one.mode)}`;
  else if (one.mode !== two.mode) text += `oldmode${modeStr(one.mode)}newmode${modeStr(two.mode)}`;
  if (drivers.isBinary(one, repo, cx) || drivers.isBinary(two, repo, cx)) return text + one.oid + two.oid;
  text += `---${one.mode ? `a/${from}` : "/dev/null"}+++${two.mode ? `b/${to}` : "/dev/null"}`;
  const read = (f: DiffSide): BStr => (f.mode ? bin(sideBytes(f, repo, cx)) : "");
  const t = compareText(read(one), read(two), opts, null);
  const add = (sign: string, lines: readonly BStr[], from: number, to: number): void => {
    for (let i = from; i < to; i++) text += sign + squeezed(lines[i]!);
  };
  for (const h of hunksOf(t, opts, null)) {
    let at = h.a0;
    for (const c of h.changes) {
      add("", t.a, at, c.a);
      add("-", t.a, c.a, (at = c.a + c.aLen));
      add("+", t.b, c.b, c.b + c.bLen);
    }
    add("", t.a, at, h.a1);
  }
  return text;
}
