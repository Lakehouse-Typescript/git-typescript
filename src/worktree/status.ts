import { byOrderFile, diffcore } from "../diff/diffcore.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions, submoduleIgnore, type SubmoduleIgnore } from "../diff/options.js";
import { DIRTY_UNTRACKED, type DiffPair } from "../diff/types.js";
import { type Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { exists, isDirectory, readText } from "../util/fsutil.js";
import { Pathspec } from "./pathspec.js";
import { listUntracked } from "./untracked.js";
import type { WorkTree } from "./worktree.js";

export interface StatusOptions {
  untracked?: "no" | "normal" | "all";
  ignored?: "no" | "traditional" | "matching";
  ignoreSubmodules?: SubmoduleIgnore | null;
  /** Default: status.renames, then diff.renames. */
  renames?: boolean;
  /** 0-60000; 0 means the usual one. */
  renameScore?: number;
  pathspec?: Pathspec | null;
  /** Compare the index with this tree or commit instead of HEAD; null for an empty tree. */
  against?: Oid | null;
  /** All changes have just been staged; what was left out then, untracked files in submodules, is no news. */
  allStaged?: boolean;
}
export interface StatusResult {
  /** HEAD against the index. */
  staged: DiffPair[];
  /** The index against the files. */
  unstaged: DiffPair[];
  /** Paths with several stages, with the stages present as bits 1, 2, 4. */
  unmerged: Map<BStr, number>;
  untracked: BStr[];
  ignored: BStr[];
  /** Percentage of tracked files present in a sparse checkout; "index" when the index itself is sparse; null otherwise. */
  sparse: number | "index" | null;
  /** Milliseconds spent looking for untracked files. */
  untrackedMs: number;
}

/** Everything `git status` knows. `ix` should be refreshed first; it is not changed. */
export function collectStatus(repo: Repository, ix: Index, wt: WorkTree, o: StatusOptions = {}): StatusResult {
  const base = statusDiffOptions(repo, o);
  const unmerged = new Map<BStr, number>();
  const all = new Map<BStr, number>();
  for (const e of ix.rows) if (e.stage !== 0) all.set(e.path, (all.get(e.path) ?? 0) | (1 << (e.stage - 1)));
  const spec = o.pathspec && !o.pathspec.empty ? o.pathspec : null;
  for (const [path, stages] of all) if (!spec || spec.matches(path)) unmerged.set(path, stages);
  const finish = (pairs: DiffPair[], opts: DiffOptions): DiffPair[] => {
    const wanted = (p: DiffPair): boolean => p.status !== "U" && !p.unmodified && !all.has(p.two.path);
    const list = pairs.filter(wanted);
    // The result is sorted by name, but the file has to be there.
    if (opts.orderFile !== null) byOrderFile(repo, opts.orderFile, list, (p) => p.two.path);
    if (opts.detectRename === "none" || !pairs.some((p) => p.one.mode === 0 && p.two.mode !== 0) || !(opts.detectRename === "copy" || list.some((p) => p.two.mode === 0))) return list;
    // What is unmerged can still be the source of a copy, or the new place of a file.
    return diffcore(pairs.filter((p) => !p.unmodified), opts, { wt }).filter(wanted);
  };
  const against = o.against === undefined ? repo.head() : o.against;
  if (against !== null && !repo.odb.has(against)) throw fatal("bad object HEAD", "OBJECT_NOT_FOUND");
  const tree = against === null ? null : repo.peelTo(against, "tree");
  const cached = base.clone();
  // What is staged is shown unless the user said to ignore submodules altogether.
  if (base.ignoreSubmodules !== "all" || repo.head() === null) cached.ignoreSubmodules = "none";
  const { trace } = repo.ctx;
  const files = base.clone();
  let unstaged = trace.region("status", "worktrees", () => finish(diffFiles(repo, ix, wt, files), files));
  if (o.allStaged && repo.config.get("diff.ignoresubmodules") === null) unstaged = unstaged.filter((p) => p.two.dirty !== DIRTY_UNTRACKED);
  const staged = trace.region("status", "index", () => finish(diffTreeIndex(repo, tree, ix, null, cached, { cached: true }), cached));
  const mode = o.untracked ?? "normal";
  let untracked: BStr[] = [];
  let ignored: BStr[] = [];
  let untrackedMs = 0;
  if (mode !== "no") {
    const start = repo.ctx.platform.now();
    const r = trace.region("status", "untracked", () => listUntracked(repo, ix, { collapse: mode === "normal", ignored: o.ignored ?? "no", pathspec: o.pathspec ?? null, wt }));
    untracked = r.untracked;
    ignored = r.ignored;
    untrackedMs = repo.ctx.platform.now() - start;
  }
  return { staged, unstaged, unmerged, untracked, ignored, sparse: sparseness(repo, ix), untrackedMs };
}

function sparseness(repo: Repository, ix: Index): number | "index" | null {
  const entries = ix.rows;
  if (entries.length === 0 || !repo.config.bool("core.sparsecheckout", false)) return null;
  if (ix.foldsRows) return "index";
  const skipped = entries.filter((e) => e.skipWorktree).length;
  return 100 - Math.trunc((100 * skipped) / entries.length);
}

function statusDiffOptions(repo: Repository, o: StatusOptions): DiffOptions {
  const c = repo.config;
  const d = new DiffOptions(repo);
  d.loadBasicConfig(c, true);
  d.orderFile = c.path("diff.orderfile", repo.ctx);
  d.recursive = true;
  d.itaInvisible = true;
  d.pathspec = o.pathspec ?? null;
  if (o.ignoreSubmodules) d.ignoreSubmodules = o.ignoreSubmodules;
  const ig = c.get("diff.ignoresubmodules");
  d.submoduleDefault = ig === null ? "none" : submoduleIgnore(ig);
  if (o.untracked === "no" && d.submoduleDefault === "none") d.submoduleDefault = "untracked";
  setRenames(repo, d, o);
  return d;
}

/** How `git status` looks for renames: by its own settings, then the ones of diff. */
export function setRenames(repo: Repository, d: DiffOptions, o: Pick<StatusOptions, "renames" | "renameScore">): void {
  const c = repo.config;
  const limit = c.int("status.renamelimit") ?? c.int("diff.renamelimit");
  if (limit !== null) d.renameLimit = limit;
  const ren = c.entry("status.renames") ?? c.entry("diff.renames");
  d.detectRename = !ren ? "rename" : /^cop(y|ies)$/i.test(ren.value ?? "") ? "copy" : c.bool(ren.key) ? "rename" : "none";
  if (o.renames !== undefined) d.detectRename = o.renames ? (d.detectRename === "copy" ? "copy" : "rename") : "none";
  if (o.renameScore !== undefined) d.renameScore = o.renameScore;
}

/** Which operation is under way: merge, rebase, cherry-pick, revert, bisect, am. */
export interface RepoState {
  merging: boolean;
  rebasing: boolean;
  interactiveRebase: boolean;
  applying: boolean;
  /** `git am` stopped at a message without a patch. */
  emptyPatch: boolean;
  /** Commit being picked or reverted; "" when a sequence is under way with nothing in conflict. */
  cherryPick: BStr | null;
  revert: BStr | null;
  bisecting: boolean;
  /** Branch being rebased, short when it is one. */
  branch: BStr | null;
  onto: BStr | null;
  /** Where `git bisect` started. */
  bisectFrom: BStr | null;
}

/** Why the next commit would be made. */
export function commitReason(repo: Repository): "commit" | "merge" | "cherry-pick" | "rebase" {
  const has = (p: BStr): boolean => exists(repo.ctx.fs, repo.gitPath(p));
  if (has("MERGE_HEAD")) return "merge";
  const pick = repo.refs.note("CHERRY_PICK_HEAD");
  if (pick === null) return "commit";
  // A command run by a rebase may pick commits of its own.
  const own = isDirectory(repo.ctx.fs, repo.gitPath("rebase-merge")) && repo.refs.note("REBASE_HEAD") === pick;
  return own ? "rebase" : "cherry-pick";
}

export function repoState(repo: Repository): RepoState {
  const { fs } = repo.ctx;
  const has = (p: BStr): boolean => exists(fs, repo.gitPath(p));
  const read = (p: BStr): BStr | null => readText(fs, repo.gitPath(p));
  const s: RepoState = { merging: false, rebasing: false, interactiveRebase: false, applying: false, emptyPatch: false, cherryPick: null, revert: null, bisecting: false, branch: null, onto: null, bisectFrom: null };
  const rebaseState = (): boolean => {
    if (isDirectory(fs, repo.gitPath("rebase-apply"))) {
      if (has("rebase-apply/applying")) {
        s.applying = true;
        const p = fs.stat(repo.gitPath("rebase-apply/patch"));
        s.emptyPatch = p !== null && p.size === 0;
      } else {
        s.rebasing = true;
        s.branch = headName(repo, "rebase-apply/head-name");
        s.onto = headName(repo, "rebase-apply/onto");
      }
      return true;
    }
    if (isDirectory(fs, repo.gitPath("rebase-merge"))) {
      if (has("rebase-merge/interactive")) s.interactiveRebase = true;
      else s.rebasing = true;
      s.branch = headName(repo, "rebase-merge/head-name");
      s.onto = headName(repo, "rebase-merge/onto");
      return true;
    }
    return false;
  };
  if (has("MERGE_HEAD")) {
    rebaseState();
    s.merging = true;
  } else if (!rebaseState()) {
    const pick = repo.refs.note("CHERRY_PICK_HEAD");
    if (pick) s.cherryPick = pick;
  } else if (s.interactiveRebase || s.rebasing) {
    const pick = repo.refs.note("CHERRY_PICK_HEAD");
    if (pick) s.cherryPick = pick;
  }
  if (has("BISECT_LOG")) {
    s.bisecting = true;
    s.bisectFrom = headName(repo, "BISECT_START");
  }
  const rev = repo.refs.note("REVERT_HEAD");
  if (rev) s.revert = rev;
  // Between two commits of a sequence only its to-do list tells what is going on.
  if (s.cherryPick === null || s.revert === null) {
    const todo = read("sequencer/todo");
    const verb = todo === null ? null : /^\s*(\w+)/.exec(todo.replace(/^\s*(#.*\n|\n)*/, ""))?.[1];
    if (s.cherryPick === null && (verb === "pick" || verb === "p") && !s.interactiveRebase && !s.rebasing) s.cherryPick = "";
    else if (s.revert === null && verb === "revert") s.revert = "";
  }
  return s;
}

/** Short branch name, abbreviated commit, or null for "detached HEAD" and missing files. */
function headName(repo: Repository, file: BStr): BStr | null {
  const t = readText(repo.ctx.fs, repo.gitPath(file));
  if (t === null) return null;
  const line = t.replace(/\n+$/, "");
  if (line === "") return null;
  if (line.startsWith("refs/heads/")) return line.slice(11);
  if (line.startsWith("refs/")) return line;
  if (/^[0-9a-f]+$/.test(line) && line.length === repo.algo.hexsz) return revisions(repo).abbrev(line);
  return line === "detached HEAD" ? null : line;
}
