import { diffcore } from "../diff/diffcore.js";
import { diffFiles, diffTreeIndex } from "../diff/compare.js";
import { DiffOptions, submoduleIgnore, type SubmoduleIgnore } from "../diff/options.js";
import type { DiffPair } from "../diff/types.js";
import type { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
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
}

/** Everything `git status` knows. `ix` should be refreshed first; it is not changed. */
export function collectStatus(repo: Repository, ix: Index, wt: WorkTree, o: StatusOptions = {}): StatusResult {
  const base = statusDiffOptions(repo, o);
  const unmerged = new Map<BStr, number>();
  for (const e of ix.entries) if (e.stage !== 0) unmerged.set(e.path, (unmerged.get(e.path) ?? 0) | (1 << (e.stage - 1)));
  const finish = (pairs: DiffPair[], opts: DiffOptions): DiffPair[] => {
    const list = pairs.filter((p) => p.status !== "U" && !p.unmodified && !unmerged.has(p.two.path));
    if (opts.detectRename === "none" || !list.some((p) => p.one.mode === 0) || !(opts.detectRename === "copy" || list.some((p) => p.two.mode === 0))) return list;
    return diffcore(list, opts, { wt });
  };
  const against = o.against === undefined ? repo.head() : o.against;
  const tree = against === null ? null : repo.peelTo(against, "tree");
  const cached = base.clone();
  // What is staged is shown unless the user said to ignore submodules altogether.
  if (base.ignoreSubmodules !== "all") cached.ignoreSubmodules = "none";
  const staged = finish(diffTreeIndex(repo, tree, ix, null, cached, { cached: true }), cached);
  const files = base.clone();
  const unstaged = finish(diffFiles(repo, ix, wt, files), files);
  const mode = o.untracked ?? "normal";
  let untracked: BStr[] = [];
  let ignored: BStr[] = [];
  if (mode !== "no") {
    const r = listUntracked(repo, ix, { collapse: mode === "normal", ignored: o.ignored ?? "no", pathspec: o.pathspec ?? null });
    untracked = r.untracked;
    ignored = r.ignored;
  }
  return { staged, unstaged, unmerged, untracked, ignored };
}

function statusDiffOptions(repo: Repository, o: StatusOptions): DiffOptions {
  const c = repo.config;
  const d = new DiffOptions(repo);
  d.loadBasicConfig(c);
  d.recursive = true;
  d.itaInvisible = true;
  d.pathspec = o.pathspec ?? null;
  if (o.ignoreSubmodules) d.ignoreSubmodules = o.ignoreSubmodules;
  const ig = c.get("diff.ignoresubmodules");
  d.submoduleDefault = ig === null ? "none" : submoduleIgnore(ig, "diff.ignoresubmodules");
  const limit = c.int("status.renamelimit") ?? c.int("diff.renamelimit");
  if (limit !== null) d.renameLimit = limit;
  const ren = c.entry("status.renames") ?? c.entry("diff.renames");
  d.detectRename = !ren ? "rename" : /^cop(y|ies)$/i.test(ren.value ?? "") ? "copy" : c.bool(ren.key) ? "rename" : "none";
  if (o.renames !== undefined) d.detectRename = o.renames ? (d.detectRename === "copy" ? "copy" : "rename") : "none";
  if (o.renameScore !== undefined) d.renameScore = o.renameScore;
  return d;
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
    const pick = repo.refs.oid("CHERRY_PICK_HEAD");
    if (pick) s.cherryPick = pick;
  } else if (s.interactiveRebase || s.rebasing) {
    const pick = repo.refs.oid("CHERRY_PICK_HEAD");
    if (pick) s.cherryPick = pick;
  }
  if (has("BISECT_LOG")) {
    s.bisecting = true;
    s.bisectFrom = headName(repo, "BISECT_START");
  }
  const rev = repo.refs.oid("REVERT_HEAD");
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
