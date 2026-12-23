import { trackingOf } from "../commit/tracking.js";
import { DIRTY_COMMITS, DIRTY_MODIFIED, DIRTY_UNTRACKED, MAX_SCORE, type DiffPair } from "../diff/types.js";
import type { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import { shortRef } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { paint } from "../util/color.js";
import { quotePath } from "../util/quote.js";
import { isGitlink } from "../platform/types.js";
import type { StatusLook } from "./status-look.js";
import type { WorkTree } from "./worktree.js";

/** One path with what happened to it in the index and in the work tree. */
interface Row {
  path: BStr;
  staged?: DiffPair;
  unstaged?: DiffPair;
  /** Stages present, for a conflict. */
  stages?: number;
}

const CONFLICT = ["", "DD", "AU", "UD", "UA", "DU", "AA", "UU"];

function rows(look: StatusLook): Row[] {
  const map = new Map<BStr, Row>();
  const at = (path: BStr): Row => {
    let r = map.get(path);
    if (!r) map.set(path, (r = { path }));
    return r;
  };
  for (const p of look.result.staged) at(p.two.path).staged = p;
  for (const p of look.result.unstaged) at(p.two.path).unstaged = p;
  for (const [path, stages] of look.result.unmerged) at(path).stages = stages;
  return [...map.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface ShortFormat {
  /** End records with NUL and leave paths as they are. */
  nul: boolean;
}

/** `git status --short` and `--porcelain`. */
export function printShort(repo: Repository, look: StatusLook, f: ShortFormat & { porcelain: boolean }): void {
  const { out, colors } = look;
  const eol = f.nul ? "\0" : "\n";
  if (look.showBranch) out.write(branchLine(repo, look) + eol);
  const quoteHigh = repo.config.bool("core.quotepath", true);
  const show = (path: BStr): BStr => {
    const p = look.relative && !f.nul ? repo.relPath(path) : path;
    if (f.nul) return p;
    const q = quotePath(p, quoteHigh);
    return q === p && p.includes(" ") ? `"${p}"` : q;
  };
  for (const r of rows(look)) {
    if (r.stages !== undefined) {
      out.write(`${paint(colors.unmerged, CONFLICT[r.stages]!)} ${show(r.path)}${eol}`);
      continue;
    }
    const x = r.staged ? paint(colors.added, r.staged.status) : " ";
    const y = r.unstaged ? paint(colors.changed, f.porcelain ? r.unstaged.status : shortLetter(r.unstaged)) : " ";
    const from = source(r);
    if (from === null) out.write(`${x}${y} ${show(r.path)}${eol}`);
    else if (f.nul) out.write(`${x}${y} ${r.path}\0${from}\0`);
    else out.write(`${x}${y} ${show(from)} -> ${show(r.path)}\n`);
  }
  for (const p of look.result.untracked) out.write(`${paint(colors.untracked, "??")} ${show(p)}${eol}`);
  for (const p of look.result.ignored) out.write(`${paint(colors.untracked, "!!")} ${show(p)}${eol}`);
}

function source(r: Row): BStr | null {
  for (const p of [r.staged, r.unstaged]) if (p && (p.status === "R" || p.status === "C")) return p.one.path;
  return null;
}

/** Submodules whose commit is as recorded show what is going on inside. */
function shortLetter(p: DiffPair): BStr {
  const { dirty } = p.two;
  if (p.status !== "M" || !dirty || dirty & DIRTY_COMMITS) return p.status;
  return dirty & DIRTY_MODIFIED ? "m" : "?";
}

function branchLine(repo: Repository, look: StatusLook): BStr {
  const c = look.colors;
  const head = (s: BStr): BStr => paint(c.header, s);
  const ref = repo.headRef();
  if (ref === null) return head("## ") + paint(c.nobranch, "HEAD (no branch)");
  const branch = shortBranch(ref);
  let line = head("## ");
  if (repo.head() === null) line += head("No commits yet on ");
  line += paint(c.localbranch, branch);
  const t = ref.startsWith("refs/heads/") ? trackingOf(repo, branch, look.aheadBehind) : null;
  if (t === null) return line;
  line += head("...") + paint(c.remotebranch, shortRef(t.ref));
  if (t.same) return line;
  line += head(" [");
  if (t.gone) line += head("gone");
  else if (t.uncounted) line += head("different");
  else {
    if (t.ahead) line += head("ahead ") + paint(c.localbranch, String(t.ahead));
    if (t.ahead && t.behind) line += head(", ");
    if (t.behind) line += head("behind ") + paint(c.remotebranch, String(t.behind));
  }
  return line + head("]");
}

export function shortBranch(ref: BStr): BStr {
  return ref.startsWith("refs/heads/") ? ref.slice(11) : ref;
}

/** `git status --porcelain=v2`. */
export function printV2(repo: Repository, look: StatusLook, ix: Index, wt: WorkTree, f: ShortFormat): void {
  const { out } = look;
  const eol = f.nul ? "\0" : "\n";
  const quoteHigh = repo.config.bool("core.quotepath", true);
  const show = (path: BStr): BStr => (f.nul ? path : quotePath(look.relative ? repo.relPath(path) : path, quoteHigh));
  if (look.showBranch) printV2Branch(repo, look, eol);
  if (look.showStash) {
    const n = repo.refs.reflog("refs/stash").length;
    if (n > 0) out.write(`# stash ${n}${eol}`);
  }
  const zero = repo.algo.nullOid;
  const all = rows(look);
  for (const r of all) {
    if (r.stages !== undefined) continue;
    const { staged, unstaged } = r;
    const e = ix.get(r.path);
    const index = staged ? { mode: staged.two.mode, oid: staged.two.oid } : { mode: unstaged!.one.mode, oid: unstaged!.one.oid };
    if (staged && !staged.two.mode) index.oid = zero;
    const head = staged ? { mode: staged.one.mode, oid: staged.one.oid } : { ...index };
    const file = unstaged ? unstaged.two.mode : index.mode;
    const xy = (staged?.status ?? ".") + (unstaged?.status ?? ".");
    const sub = submoduleState(r, e?.mode ?? 0);
    const modes = [head.mode, index.mode, file].map(octal).join(" ");
    const from = source(r);
    if (from === null) out.write(`1 ${xy} ${sub} ${modes} ${head.oid} ${index.oid} ${show(r.path)}${eol}`);
    else {
      const p = [staged, unstaged].find((q) => q && (q.status === "R" || q.status === "C"))!;
      const score = `${p.status}${Math.floor((p.score * 100) / MAX_SCORE)}`;
      out.write(`2 ${xy} ${sub} ${modes} ${head.oid} ${index.oid} ${score} ${show(r.path)}${f.nul ? "\0" : "\t"}${show(from)}${eol}`);
    }
  }
  for (const r of all) {
    if (r.stages === undefined) continue;
    const st = ix.stages(r.path);
    const file = wt.lstat(r.path);
    const mode = file ? wt.modeFor(file, st[1] ?? st[2] ?? st[0]) : 0;
    const modes = [...st.map((e) => e?.mode ?? 0), mode].map(octal).join(" ");
    const oids = st.map((e) => e?.oid ?? zero).join(" ");
    const link = st.some((e) => e && isGitlink(e.mode)) || isGitlink(mode);
    out.write(`u ${CONFLICT[r.stages]!} ${link ? "S..." : "N..."} ${modes} ${oids} ${show(r.path)}${eol}`);
  }
  for (const p of look.result.untracked) out.write(`? ${show(p)}${eol}`);
  for (const p of look.result.ignored) out.write(`! ${show(p)}${eol}`);
}

const octal = (m: number): string => m.toString(8).padStart(6, "0");

function submoduleState(r: Row, mode: number): string {
  if (![mode, r.staged?.one.mode ?? 0, r.unstaged?.two.mode ?? 0].some(isGitlink)) return "N...";
  const dirty = r.unstaged?.two.dirty ?? 0;
  return `S${dirty & DIRTY_COMMITS ? "C" : "."}${dirty & DIRTY_MODIFIED ? "M" : "."}${dirty & DIRTY_UNTRACKED ? "U" : "."}`;
}

function printV2Branch(repo: Repository, look: StatusLook, eol: BStr): void {
  const { out } = look;
  out.write(`# branch.oid ${repo.head() ?? "(initial)"}${eol}`);
  const ref = repo.headRef();
  if (ref === null) {
    out.write(`# branch.head (detached)${eol}`);
    return;
  }
  const branch = shortBranch(ref);
  out.write(`# branch.head ${branch}${eol}`);
  const t = ref.startsWith("refs/heads/") ? trackingOf(repo, branch, look.aheadBehind) : null;
  if (t === null) return;
  out.write(`# branch.upstream ${shortRef(t.ref)}${eol}`);
  if (!t.gone) out.write(t.uncounted ? `# branch.ab +? -?${eol}` : `# branch.ab +${t.ahead} -${t.behind}${eol}`);
}
