import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { join } from "../util/paths.js";
import { mergeBases } from "./graph.js";
import { revisions } from "./parse.js";

/** Telling revisions, options and paths apart on a command line like `git diff <options> <revisions> [--] <paths>`. */

export interface NamedRevision {
  name: BStr;
  oid: Oid;
  /** For `tree:path` and `:path`. */
  mode?: number;
  path?: BStr;
  /** From "^A", or the left end of "A..B". */
  hidden: boolean;
  /** The part of "A...B" it is. */
  symmetric?: "left" | "right" | "base";
  /** Part of any kind of range. */
  range?: boolean;
}

const HINT = "Use '--' to separate paths from revisions, like this:\n'git <command> [<revision>...] -- [<file>...]'";

/** What one argument names: one revision, or several for ranges and `^@`, `^!`, `^-`. Null when it is no revision. */
export function parseRevision(repo: Repository, arg: BStr, o: { quiet?: boolean } = {}): NamedRevision[] | null {
  const revs = revisions(repo);
  const dots = arg.indexOf("..");
  if (dots >= 0 && arg !== "..") {
    const three = arg[dots + 2] === ".";
    const a = arg.slice(0, dots) || "HEAD";
    const b = arg.slice(dots + (three ? 3 : 2)) || "HEAD";
    const left = a.startsWith("^") ? null : revs.find(a, { want: "committish", quiet: o.quiet });
    const right = left && !b.startsWith("^") ? revs.find(b, { want: "committish", quiet: o.quiet }) : null;
    if (left && right) {
      if (!three) return [{ name: a, ...left, hidden: true, range: true }, { name: b, ...right, hidden: false, range: true }];
      const x = repo.peelTo(left.oid, "commit");
      const y = repo.peelTo(right.oid, "commit");
      if (x === null || y === null) return null;
      const bases = mergeBases(repo, x, y).map((oid): NamedRevision => ({ name: arg, oid, hidden: true, symmetric: "base", range: true }));
      return [...bases, { name: a, oid: x, hidden: false, symmetric: "left", range: true }, { name: b, oid: y, hidden: false, symmetric: "right", range: true }];
    }
  }
  const m = /^(\^?)(.+)\^(@|!|-(\d*))$/.exec(arg);
  if (m) {
    const f = revs.find(m[2]!, { want: "committish", quiet: o.quiet });
    const oid = f && repo.peelTo(f.oid, "commit");
    if (oid) {
      const { parents } = repo.node(oid);
      const not = m[1] !== "";
      const self: NamedRevision = { name: m[2]!, oid, hidden: not };
      const up = (list: readonly Oid[], hidden: boolean): NamedRevision[] => list.map((p) => ({ name: arg, oid: p, hidden, range: true }));
      if (m[3] === "@") return up(parents, not);
      if (m[3] === "!") return [...up(parents, !not), self];
      const n = m[4] ? Number(m[4]) : 1;
      if (n >= 1 && n <= parents.length) return [...up([parents[n - 1]!], !not), self];
      return null;
    }
  }
  const hidden = arg.startsWith("^");
  const name = hidden ? arg.slice(1) : arg;
  const f = revs.find(name, { want: hidden ? "committish" : undefined, quiet: o.quiet });
  return f ? [{ name, oid: f.oid, mode: f.mode, path: f.path, hidden }] : null;
}

/** Whether a path argument makes sense without a file of that name. */
const looksLikePathspec = (a: BStr): boolean => a.startsWith(":(") || a.startsWith(":/") || a.startsWith(":!") || a.startsWith(":^") || /[*?[\\]/.test(a);

function onDisk(repo: Repository, arg: BStr): boolean {
  if (arg.startsWith(":/")) {
    if (arg.length === 2) return true;
    arg = arg.slice(2);
    return repo.workTree !== null && repo.ctx.fs.lstat(join(repo.workTree, arg)) !== null;
  }
  if (looksLikePathspec(arg)) return true;
  const base = repo.workTree === null ? repo.ctx.cwd : join(repo.workTree, repo.prefix);
  try {
    return repo.ctx.fs.lstat(join(base, arg)) !== null;
  } catch {
    return false;
  }
}

/** Complain when a revision could also be a file. */
export function refuseBoth(repo: Repository, arg: BStr): void {
  if (repo.workTree === null || arg.startsWith(":") || looksLikePathspec(arg) || !onDisk(repo, arg)) return;
  throw fatal(`ambiguous argument '${arg}': both revision and filename\n${HINT}`, "INVALID_ARGUMENT");
}

export function requirePath(repo: Repository, arg: BStr, first: boolean): void {
  if (arg.startsWith("-")) throw fatal(`option '${arg}' must come before non-option arguments`, "INVALID_ARGUMENT");
  if (onDisk(repo, arg)) return;
  if (first) throw revisions(repo).unknown(arg);
  throw fatal(`${arg}: no such path in the working tree.\nUse 'git <command> -- <path>...' to specify paths that do not exist locally.`, "NOT_FOUND");
}

export interface SplitArguments {
  revisions: NamedRevision[];
  paths: BStr[];
  sawDashDash: boolean;
}

/** `option` handles arguments starting with "-" and returns the index of the last one it used, or -1 to refuse. */
export function splitArguments(repo: Repository, args: readonly BStr[], option: (args: readonly BStr[], i: number) => number): SplitArguments {
  const out: SplitArguments = { revisions: [], paths: [], sawDashDash: false };
  let end = args.indexOf("--");
  if (end >= 0) {
    out.sawDashDash = true;
    out.paths = args.slice(end + 1);
  } else end = args.length;
  const head = args.slice(0, end);
  for (let i = 0; i < head.length; i++) {
    const a = head[i]!;
    if (a.length > 1 && a[0] === "-") {
      const used = option(head, i);
      if (used >= 0) {
        i = used;
        continue;
      }
    }
    const found = a === "" ? null : parseRevision(repo, a);
    if (found) {
      if (!out.sawDashDash) refuseBoth(repo, a);
      out.revisions.push(...found);
      continue;
    }
    if (out.sawDashDash) throw fatal(`bad revision '${a}'`, "REVISION_NOT_FOUND");
    head.slice(i).forEach((p, k) => {
      if (p !== "" || k) requirePath(repo, p, k === 0);
    });
    out.paths = head.slice(i);
    break;
  }
  return out;
}
