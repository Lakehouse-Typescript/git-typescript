import { parseBool, parseConfig } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { trimEndBytes, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { exists, readDirOrEmpty, readText } from "../util/fsutil.js";
import { basename, isAbs, normalizeAbs } from "../util/paths.js";

/** The work trees of one repository: the main one, and those made by `git worktree add`. */

export interface LinkedWorktree {
  /** Name under $GIT_DIR/worktrees; null for the main one. */
  id: BStr | null;
  path: BStr;
  gitDir: BStr;
  head: Oid | null;
  /** Full ref name when on a branch. */
  branch: BStr | null;
  detached: boolean;
  bare: boolean;
  /** Reason, "" when locked without one. */
  locked: BStr | null;
  prunable: BStr | null;
  current: boolean;
}

/** Text of a one-line file, or null. */
function line(repo: Repository, path: BStr): BStr | null {
  try {
    const t = readText(repo.ctx.fs, path);
    return t === null ? null : trimEndBytes(t);
  } catch {
    return null;
  }
}

/** Path of the ".git" file a linked work tree is registered with; null when the record is broken. */
export function registeredGitFile(repo: Repository, id: BStr): BStr | null {
  const dir = `${repo.commonDir}/worktrees/${id}`;
  const t = line(repo, dir + "/gitdir");
  if (t === null || t === "") return null;
  return normalizeAbs(isAbs(t) ? t : `${dir}/${t}`);
}

export type PruneVerdict = { prune: true; reason: BStr } | { prune: false; path: BStr | null; reason?: BStr };

/** Whether the record of a linked work tree has lost its files. `expire`: only records unused since then. */
export function pruneVerdict(repo: Repository, id: BStr, expire: number): PruneVerdict {
  const { fs } = repo.ctx;
  const dir = `${repo.commonDir}/worktrees/${id}`;
  const st = fs.stat(dir);
  if (!st || (st.mode & 0o170000) !== 0o040000) return { prune: true, reason: "not a valid directory" };
  if (exists(fs, dir + "/locked")) return { prune: false, path: null };
  try {
    if (readText(fs, dir + "/gitdir") === null) return { prune: true, reason: "gitdir file does not exist" };
  } catch (e) {
    return { prune: true, reason: `unable to read gitdir file (${strerror(e)})` };
  }
  const path = registeredGitFile(repo, id);
  if (path === null) return { prune: true, reason: "invalid gitdir file" };
  if (!exists(fs, path)) {
    const reason = "gitdir file points to non-existent location";
    const ix = fs.stat(dir + "/index");
    // A fresh index means the tree was in use not long ago.
    if (ix && ix.mtimeSec > expire) return { prune: false, path, reason };
    return { prune: true, reason };
  }
  return { prune: false, path };
}

/** Where the files of the main work tree are; the git directory itself when there are none. */
export function mainPath(repo: Repository): BStr {
  const { commonDir } = repo;
  return basename(commonDir) === ".git" ? commonDir.slice(0, -5) || "/" : commonDir;
}

/** The main work tree can be bare by a setting of its own, which a linked one does not see. */
function mainIsBare(repo: Repository): boolean {
  const { config, commonDir } = repo;
  const own = config.bool("extensions.worktreeconfig", false) ? readText(repo.ctx.fs, `${commonDir}/config.worktree`) : null;
  const last = own === null ? undefined : parseConfig(own).filter((e) => e.key === "core.bare").pop();
  return (last !== undefined && parseBool(last.value) === true) || config.bool("core.bare", repo.bare);
}

function describe(repo: Repository, id: BStr | null, path: BStr, expire: number): LinkedWorktree {
  const gitDir = id === null ? repo.commonDir : `${repo.commonDir}/worktrees/${id}`;
  const w: LinkedWorktree = { id, path, gitDir, head: null, branch: null, detached: false, bare: false, locked: null, prunable: null, current: gitDir === repo.gitDir };
  if (id === null && !(w.current && repo.workTree !== null)) w.bare = mainIsBare(repo);
  const refs = w.current ? repo.refs : repo.openRefs(gitDir);
  try {
    const at = refs.resolve("HEAD");
    if (at?.chain.length) w.branch = at.name;
    else w.detached = at !== null;
    w.head = at?.oid ?? null;
  } catch {
    // A damaged HEAD is shown as missing.
  }
  if (id !== null) {
    w.locked = line(repo, gitDir + "/locked")?.replace(/^[ \t\n\r]+/, "") ?? null;
    if (w.locked === null) {
      const v = pruneVerdict(repo, id, expire);
      if (v.prune) w.prunable = v.reason;
    }
  }
  return w;
}

/** Every work tree of the repository, the main one first, the others by path. */
export function listWorktrees(repo: Repository, o: { expire?: number } = {}): LinkedWorktree[] {
  const expire = o.expire ?? Number.MAX_SAFE_INTEGER;
  const linked: LinkedWorktree[] = [];
  for (const d of readDirOrEmpty(repo.ctx.fs, repo.commonDir + "/worktrees")) {
    const file = registeredGitFile(repo, d.name);
    if (file === null) continue;
    linked.push(describe(repo, d.name, file.endsWith("/.git") ? file.slice(0, -5) : file, expire));
  }
  linked.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return [describe(repo, null, mainPath(repo), expire), ...linked];
}

/** Full name of the branch that a file of a stopped rebase or bisect names. */
function fullName(name: BStr | null): BStr | null {
  return name === null || name === "" || name === "detached HEAD" ? null : name.startsWith("refs/") ? name : `refs/heads/${name}`;
}
const rebased = (repo: Repository, w: LinkedWorktree): (BStr | null)[] => ["rebase-merge", "rebase-apply"].map((d) => fullName(line(repo, `${w.gitDir}/${d}/head-name`)));
/** Where a bisection under way began, when that was a branch. */
function bisected(repo: Repository, w: LinkedWorktree): BStr | null {
  if (!exists(repo.ctx.fs, `${w.gitDir}/BISECT_LOG`)) return null;
  const start = line(repo, `${w.gitDir}/BISECT_START`);
  return start !== null && start.length === repo.algo.hexsz && /^[0-9a-f]+$/.test(start) ? null : fullName(start);
}
/** What a work tree is in the middle of with a branch. */
export function busyWith(repo: Repository, w: LinkedWorktree, ref: BStr): "rebase" | "bisect" | null {
  return rebased(repo, w).includes(ref) ? "rebase" : bisected(repo, w) === ref ? "bisect" : null;
}

/** Branches that some work tree has checked out, or will return to after a rebase or bisect. */
export function branchesInUse(repo: Repository, o: { ignoreCurrent?: boolean } = {}): Map<BStr, LinkedWorktree> {
  const out = new Map<BStr, LinkedWorktree>();
  const claim = (ref: BStr | null, w: LinkedWorktree): void => {
    if (ref !== null && ref !== "" && !out.has(ref)) out.set(ref, w);
  };
  for (const w of listWorktrees(repo)) {
    if (w.current && o.ignoreCurrent) continue;
    if (!w.bare) claim(w.branch, w);
    for (const ref of rebased(repo, w)) claim(ref, w);
    claim(bisected(repo, w), w);
    // Triples of ref, old id and new id for `rebase --update-refs`.
    const updates = readText(repo.ctx.fs, `${w.gitDir}/rebase-merge/update-refs`)?.split("\n") ?? [];
    for (let i = 0; i + 2 < updates.length; i += 3) claim(updates[i]!, w);
  }
  return out;
}

/** The work tree that has a branch checked out or in the middle of a rebase or bisect. */
export function worktreeUsing(repo: Repository, ref: BStr, o: { ignoreCurrent?: boolean } = {}): LinkedWorktree | null {
  return branchesInUse(repo, o).get(ref) ?? null;
}

/** Fail when a work tree is on a branch, or has left it only for a rebase or bisect that goes on. */
export function refuseIfUsed(repo: Repository, ref: BStr, o: { ignoreCurrent?: boolean; evenWhenOnIt?: boolean } = {}): void {
  const all = listWorktrees(repo);
  if (o.ignoreCurrent && !o.evenWhenOnIt && all.some((w) => w.current && w.branch === ref)) return;
  const has = (w: LinkedWorktree): boolean => !w.bare && (w.branch === ref || (w.detached && busyWith(repo, w, ref) !== null));
  const w = all.find((x) => !(x.current && o.ignoreCurrent) && has(x));
  if (w) throw fatal(`'${ref.replace(/^refs\/heads\//, "")}' is already used by worktree at '${w.path}'`, "IN_USE");
}

/** The work tree a user means by a path or by its unique last components. */
export function findWorktree(repo: Repository, list: readonly LinkedWorktree[], arg: BStr): LinkedWorktree | null {
  if (arg === "") return null;
  if (!isAbs(arg)) {
    const want = arg.replace(/\/+$/, "");
    const hits = list.filter((w) => w.path === want || w.path.endsWith("/" + want));
    if (hits.length === 1) return hits[0]!;
  }
  const real = (p: BStr): BStr => {
    try {
      return repo.ctx.fs.realpath(p);
    } catch {
      return normalizeAbs(p);
    }
  };
  const abs = real(repo.ctx.abs(arg));
  return list.find((w) => w.path === abs || real(w.path) === abs) ?? null;
}
