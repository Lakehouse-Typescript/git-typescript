import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions } from "../diff/options.js";
import type { DiffPair, DiffSide } from "../diff/types.js";
import { splitMessage } from "../objects/commit.js";
import type { Oid } from "../objects/hash.js";
import { isDir, isGitlink } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { mergeBases, walkCommits } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import type { Pathspec } from "../worktree/pathspec.js";
import type { StatusLook } from "../worktree/status-look.js";
import { WorkTree } from "../worktree/worktree.js";
import { submodules } from "./modules.js";
import { openSubmodule } from "./repo.js";

export interface SummaryOptions {
  /** Compare the commit with the index, the index with the files, or the commit with the files. */
  what: "cached" | "files" | "all";
  /** null: an empty tree. */
  commit: Oid | null;
  /** Commits to list per submodule; negative for all. */
  limit: number;
  /** Skip submodules that are set to be ignored. */
  honorIgnore?: boolean;
  pathspec?: Pathspec | null;
  /** Show paths from the top of the work tree. */
  fromTop?: boolean;
}

/** Commits added to and removed from submodules, as `git submodule summary` shows them. */
export function submoduleSummary(repo: Repository, o: SummaryOptions): BStr {
  if (o.limit === 0) return "";
  const opts = new DiffOptions(repo);
  opts.recursive = true;
  opts.ignoreSubmodules = "dirty";
  opts.pathspec = o.pathspec ?? null;
  const wt = new WorkTree(repo);
  const ix = repo.readIndex();
  const tree = o.commit === null ? null : repo.peelTo(o.commit, "tree");
  const pairs = o.what === "files" ? diffFiles(repo, ix, wt, opts) : diffTreeIndex(repo, tree, ix, wt, opts, { cached: o.what === "cached" });
  let out = "";
  for (const p of pairs) {
    if (!isGitlink(p.one.mode) && !isGitlink(p.two.mode)) continue;
    const { path } = p.two;
    // One that is gone from the work tree is told about all the same.
    if (o.honorIgnore && p.one.mode !== 0 && (o.what !== "files" || isGitlink(p.two.mode)) && submodules(repo).byPath(path)?.ignore === "all") continue;
    const gone = p.status !== "U" && (p.two.mode === 0 || (p.one.mode !== 0 && isGitlink(p.one.mode) !== isGitlink(p.two.mode)));
    const sub = openSubmodule(repo, path);
    if (!gone && !sub) continue;
    out += describe(repo, p, sub, o);
  }
  return out;
}

function describe(repo: Repository, p: DiffPair, sub: Repository | null, o: SummaryOptions): BStr {
  const { path } = p.two;
  const shown = o.fromTop ? path : repo.relPath(path);
  const zero = repo.algo.nullOid;
  const end = (s: DiffSide): Oid => {
    if (s.mode === 0) return zero;
    if (isGitlink(s.mode)) return s.oid === zero || s.worktree ? (sub?.head() ?? zero) : s.oid;
    return s.oid === zero || s.worktree ? fileOid(repo, path) : s.oid;
  };
  const a = end(p.one);
  const b = end(p.two);
  const from = isGitlink(p.one.mode);
  const to = isGitlink(p.two.mode);
  const short = (oid: Oid, link: boolean): BStr => {
    if (oid === zero) return zero.slice(0, 7);
    const home = link ? sub : repo;
    return home && home.odb.has(oid) ? revisions(home).abbrev(oid) : oid.slice(0, 7);
  };
  const typeChanged = p.one.mode !== 0 && p.two.mode !== 0 && from !== to;
  const range = typeChanged
    ? `${short(a, from)}(${from ? "submodule" : "blob"})->${short(b, to)}(${to ? "submodule" : "blob"})`
    : `${short(a, from || p.one.mode === 0)}...${short(b, to || p.two.mode === 0)}`;
  const head = `* ${shown} ${range}`;
  const placed = typeChanged && !to ? repo.ctx.fs.stat(`${repo.requireWorkTree()}/${path}`) : null;
  if (placed && !isDir(placed.mode)) repo.ctx.err(`fatal: exec 'rev-parse': cd to '${path}' failed: Not a directory\n`);
  if (!sub || p.status === "D") return `${head}:\n\n`;
  const missing = [from ? a : null, to ? b : null].filter((oid): oid is Oid => oid !== null && sub.odb.tryInfo(oid)?.type !== "commit");
  if (missing.length) return `${head}:\n  Warn: ${shown} doesn't contain commit${missing.length > 1 ? "s" : ""} ${missing.join(" and ")}\n\n`;
  const { lines, total } = from && to ? between(sub, a, b, o.limit) : single(sub, to ? b : a, to ? ">" : "<");
  return `${head} (${total}):\n${lines.map((l) => `  ${l}\n`).join("")}\n`;
}

function fileOid(repo: Repository, path: BStr): Oid {
  const wt = new WorkTree(repo);
  if (!wt.lstat(path)) return repo.algo.nullOid;
  const st = repo.ctx.fs.stat(wt.abs(path));
  if (st && !isDir(st.mode)) return wt.hashFile(path, st);
  repo.ctx.error(`couldn't hash object from '${path}'`);
  return repo.algo.nullOid;
}

const line = (sub: Repository, mark: string, oid: Oid): BStr => `${mark} ${splitMessage(sub.commit(oid).message).subject}`;

function single(sub: Repository, tip: Oid, mark: string): { lines: BStr[]; total: number } {
  let total = 0;
  for (let c: Oid | undefined = tip; c !== undefined; c = sub.node(c).parents[0]) total++;
  return { lines: [line(sub, mark, tip)], total };
}

/** Commits on either side only, following first parents. */
function between(sub: Repository, a: Oid, b: Oid, limit: number): { lines: BStr[]; total: number } {
  const exclude = mergeBases(sub, a, b);
  const left = new Set<Oid>();
  for (const c of walkCommits(sub, { include: [a], exclude, firstParent: true })) left.add(c.oid);
  const lines: BStr[] = [];
  let total = 0;
  for (const c of walkCommits(sub, { include: [a, b], exclude, firstParent: true })) {
    total++;
    if (limit < 0 || lines.length < limit) lines.push(line(sub, left.has(c.oid) ? "<" : ">", c.oid));
  }
  return { lines, total };
}

/** The part of the summary that belongs to staged or to unstaged changes. */
export function statusSummary(repo: Repository, look: StatusLook, staged: boolean): BStr {
  let commit = repo.head();
  if (look.amend && commit !== null) commit = repo.node(commit).parents[0] ?? null;
  return submoduleSummary(repo, { what: staged ? "cached" : "files", commit, limit: look.submoduleSummary, honorIgnore: true, fromTop: true });
}
