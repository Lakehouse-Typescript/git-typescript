import { reflogAction } from "../commit/create.js";
import { createAutostash, reportLocalChanges } from "../merge/autostash.js";
import { printStat } from "../merge/stat.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { forkPoint } from "../revision/fork-point.js";
import { mergeBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { refuseIfUsed } from "../worktree/linked.js";
import { planRebase, type PlanOptions } from "./plan.js";
import { applyPatches } from "./rebase-apply.js";
import { clearRebase, forgetStops, restoreAutostash } from "./rebase-finish.js";
import { RebaseState, type RebaseOptions } from "./rebase-state.js";
import { newRoot, Rebase } from "./rebase.js";
import { moveHead, Site } from "./site.js";
import { TODO, TodoEditor, trackRefs } from "./todo-edit.js";
import { formatItem, formatTodo, meldsNext, type TodoItem } from "./todo.js";

/** Starting a rebase. */

export interface RebaseRequest {
  /** Commits that are not to be rebased; null takes the configured upstream. */
  upstream: BStr | null;
  branch: BStr | null;
  onto: BStr | null;
  keepBase: boolean;
  root: boolean;
  backend: "apply" | "merge";
  /** Let the user edit the list. */
  interactive: boolean;
  autosquash: boolean;
  merges: PlanOptions["merges"];
  execs: BStr[];
  updateRefs: boolean;
  keepEmpty: boolean;
  /** null: only with --keep-base. */
  reapply: boolean | null;
  /** Make new commits even where nothing changes. */
  force: boolean;
  /** Every commit may come out different, even in its old place. */
  rewrites: boolean;
  stat: boolean;
  verify: boolean;
  /** null: only when no upstream was given. */
  forkPoint: boolean | null;
  autostash: boolean;
  /** Further options for `git am`. */
  mail: BStr[];
  options: RebaseOptions;
}

/** What is rebased onto what. */
export interface RebasePoints {
  head: Oid;
  /** Full name, or null when no branch is moved. */
  branch: BStr | null;
  upstream: Oid | null;
  onto: Oid;
  ontoName: BStr;
  restrict: Oid | null;
}

/** The commit a name stands for. */
function commitNamed(repo: Repository, name: BStr, message: string): Oid {
  const found = revisions(repo).find(name, { want: "committish" });
  const oid = found && repo.peelTo(found.oid, "commit");
  if (found && oid === null) repo.ctx.error(`object ${found.oid} is a ${repo.odb.info(found.oid).type}, not a commit`);
  if (!oid) throw fatal(message, "REVISION_NOT_FOUND");
  return oid;
}

function defaultUpstream(repo: Repository): BStr {
  const { ctx, config } = repo;
  const branch = repo.headRef()?.replace(/^refs\/heads\//, "") ?? null;
  const name = branch === null ? null : config.get(`branch.${branch}.merge`) && revisions(repo).tryUpstream(branch);
  if (name) return name;
  let text = `${branch === null ? "You are not currently on a branch." : "There is no tracking information for the current branch."}\nPlease specify which branch you want to rebase against.\nSee git-rebase(1) for details.\n\n    git rebase '<branch>'\n\n`;
  if (branch !== null) {
    text += `If you wish to set tracking information for this branch you can do so with:\n\n    git branch --set-upstream-to=${config.get(`branch.${branch}.remote`) ?? "<remote>"}/<branch> ${branch}\n\n`;
  }
  ctx.out(text);
  throw new ExitError(1);
}

function singleBase(repo: Repository, a: Oid, b: Oid): Oid | null {
  const bases = mergeBases(repo, a, b);
  return bases.length === 1 ? bases[0]! : null;
}

export async function startRebase(repo: Repository, r: RebaseRequest): Promise<number> {
  const { ctx } = repo;
  const { options: o } = r;
  if (r.upstream === "-") r.upstream = "@{-1}";
  const upstreamName = r.root ? null : (r.upstream ?? defaultUpstream(repo));
  const upstream = upstreamName === null ? null : commitNamed(repo, upstreamName, `invalid upstream '${upstreamName}'`);
  const own = findBranch(repo, r.branch);
  const { onto, name: ontoName } = findOnto(repo, r, upstream, upstreamName, own);
  if (r.branch !== null && own.branch !== null) refuseIfUsed(repo, own.branch, { ignoreCurrent: true, evenWhenOnIt: true });

  const points: RebasePoints = { ...own, upstream: r.keepBase && r.reapply !== false ? onto : upstream, onto, ontoName, restrict: null };
  if ((r.forkPoint ?? (r.upstream === null && !r.keepBase)) && upstreamName !== null) {
    const found = revisions(repo).findRef(upstreamName, { warn: false });
    if (!found) throw fatal(`No such ref: '${upstreamName}'`);
    if (found.count > 1) throw fatal(`Ambiguous refname: '${upstreamName}'`);
    points.restrict = forkPoint(repo, found.ref, own.head);
  }

  const state = new RebaseState(repo, r.backend === "apply" ? "rebase-apply" : "rebase-merge");
  if (r.autostash) {
    await createAutostash(repo, (oid) => {
      state.create();
      state.write("autostash", `${oid}\n`);
    });
  }
  const giveUp = async (status: number): Promise<number> => {
    await restoreAutostash(repo, state);
    clearRebase(repo, state);
    return status;
  };
  // Some files count as changed whatever is done to them.
  if (blamesLocalChanges(repo)) {
    if (r.autostash) return giveUp(1);
    throw new ExitError(1);
  }
  if (!r.interactive) repo.refs.setNote("AUTO_MERGE", null);

  if (!r.interactive && !r.execs.length && !r.autosquash && !r.rewrites && isUpToDate(repo, points)) {
    const name = r.branch ?? own.branch?.replace(/^refs\/heads\//, "");
    const what = name === undefined ? "HEAD" : `Current branch ${name}`;
    if (!r.force) {
      if (r.branch !== null && !switchTo(repo, own, r.branch)) return giveUp(1);
      if (!o.quiet) ctx.out(`${what} is up to date.\n`);
      ctx.stdout.flush();
      forgetStops(repo);
      return giveUp(0);
    }
    if (!o.quiet) ctx.out(`${what} is up to date, rebase forced.\n`);
    ctx.stdout.flush();
  }

  if (r.verify && repo.hasHook("pre-rebase")) {
    const status = repo.hook("pre-rebase", [r.upstream ?? upstreamName ?? "--root", ...(r.branch === null ? [] : [r.branch])]);
    if (status !== null && status !== 0) {
      ctx.error("The pre-rebase hook refused to rebase.");
      return giveUp(1);
    }
  }

  if (r.stat) showUpstreamChanges(repo, points, o.verbose);
  if (r.backend === "apply") return applyPatches(repo, state, points, r, giveUp);

  if (r.root && r.onto === null) o.root = onto;
  return runList(repo, state, points, r, giveUp);
}

/** What is rebased: a branch, a commit, or where we are. */
function findBranch(repo: Repository, name: BStr | null): { head: Oid; branch: BStr | null } {
  if (name === null) {
    const head = repo.head();
    if (head === null) throw fatal("Could not resolve HEAD to a commit");
    return { head, branch: repo.headRef() };
  }
  const full = `refs/heads/${name}`;
  const at = repo.refs.oid(full);
  if (at !== null) return { head: at, branch: full };
  return { head: commitNamed(repo, name, `no such branch/commit '${name}'`), branch: null };
}

function findOnto(repo: Repository, r: RebaseRequest, upstream: Oid | null, upstreamName: BStr | null, own: { head: Oid; branch: BStr | null }): { onto: Oid; name: BStr } {
  if (r.keepBase) {
    const onto = singleBase(repo, upstream!, own.head);
    if (onto === null) throw fatal(`'${upstreamName!}': need exactly one merge base with branch`);
    return { onto, name: `${upstreamName!}...${r.branch ?? own.branch?.replace(/^refs\/heads\//, "") ?? "HEAD"}` };
  }
  if (r.onto === null) {
    if (upstream !== null) return { onto: commitNamed(repo, upstreamName!, ""), name: upstreamName! };
    const root = newRoot(repo);
    return { onto: root, name: root };
  }
  const dots = r.onto.indexOf("...");
  if (dots >= 0) {
    const side = (s: BStr): Oid | null => revisions(repo).tryCommit(s || "HEAD");
    const [a, b] = [side(r.onto.slice(0, dots)), side(r.onto.slice(dots + 3))];
    const onto = a === null || b === null ? null : singleBase(repo, a, b);
    if (onto === null) throw fatal(`'${r.onto}': need exactly one merge base`);
    return { onto, name: r.onto };
  }
  return { onto: commitNamed(repo, r.onto, `Does not point to a valid commit '${r.onto}'`), name: r.onto };
}

function blamesLocalChanges(repo: Repository): boolean {
  const site = new Site(repo);
  site.refresh();
  if (!reportLocalChanges(repo, site.ix, site.wt, "cannot rebase")) return false;
  repo.ctx.error("Please commit or stash them.");
  return true;
}

/** Whether the commits are on top of `onto` in one line already. */
function isUpToDate(repo: Repository, p: RebasePoints): boolean {
  if (singleBase(repo, p.onto, p.head) !== p.onto) return false;
  if (p.restrict !== null && p.restrict !== p.onto) return false;
  if (p.upstream === null || singleBase(repo, p.upstream, p.head) !== p.onto) return false;
  for (let at: Oid | undefined = p.head; at !== undefined && at !== p.onto; ) {
    const parents: readonly Oid[] = repo.node(at).parents;
    if (parents.length > 1) return false;
    at = parents[0];
  }
  return true;
}

function showUpstreamChanges(repo: Repository, p: RebasePoints, verbose: boolean): void {
  const base = mergeBases(repo, p.onto, p.head)[0] ?? null;
  if (verbose) repo.ctx.out(base === null ? `Changes to ${p.onto}:\n` : `Changes from ${base} to ${p.onto}:\n`);
  printStat(repo, base ?? repo.algo.emptyTree, p.onto, { plain: true });
}

/** Go to the branch that was named, when nothing else is to do. */
function switchTo(repo: Repository, to: { head: Oid; branch: BStr | null }, name: BStr): boolean {
  const ok = moveHead(repo, to.head, to.branch, `${reflogAction(repo, "rebase")}: checkout ${name}`);
  if (!ok) repo.ctx.error(`could not switch to ${name}`);
  return ok;
}

/** Write the list, let the user change it, go to the new base and work the list off. */
async function runList(repo: Repository, state: RebaseState, p: RebasePoints, r: RebaseRequest, giveUp: (status: number) => Promise<number>): Promise<number> {
  const { ctx } = repo;
  const { options: o } = r;
  const { title, list: planned } = makeList(repo, p, r);
  state.create();
  state.write("head-name", `${p.branch ?? "detached HEAD"}\n`);
  state.write("onto", `${p.onto}\n`);
  state.write("orig-head", `${p.head}\n`);
  state.saveOptions(o);

  const editor = new TodoEditor(repo, state);
  editor.backUp(planned, title);
  let list: TodoItem[] = planned;
  let ok = true;
  if (r.interactive) {
    const edited = await editor.start(planned, title);
    if (edited === null) return giveUp(1);
    if (edited.ok && !edited.list.some((t) => t.kind !== "comment")) {
      await giveUp(1);
      ctx.error("nothing to do");
      return 1;
    }
    ({ list, ok } = edited);
  } else list = planned.filter((t) => t.kind !== "comment" || t.line === "");
  if (ok) trackRefs(repo, state, list);
  const skip = ok && !r.force ? countDone(repo, list, p.onto) : { from: p.onto, count: 0 };
  if (skip.count) state.write("done", list.splice(0, skip.count).map((t) => `${formatItem(repo, t)}\n`).join(""));
  if (ok) state.write(TODO, formatTodo(repo, list));
  repo.refs.rememberHead(p.head);
  if (!moveHead(repo, skip.from, null, `${reflogAction(repo, "rebase")} (start): checkout ${p.ontoName}`)) {
    await giveUp(1);
    ctx.error("could not detach HEAD");
    return 1;
  }
  for (const ref of ["AUTO_MERGE", "REBASE_HEAD"]) repo.refs.setNote(ref, null);
  removeFile(ctx.fs, repo.gitPath("MERGE_LABELS"));
  if (!ok) return 1;
  const run = new Rebase(repo, state, state.loadOptions());
  if (r.force) run.o.fastForward = false;
  if (skip.from !== p.onto && meldsNext(list)) state.write("rewritten-pending", `${skip.from}\n`);
  run.list = list.map((t) => (t.kind === "comment" ? t : { ...t, line: "" }));
  return run.run(skip.count);
}

function makeList(repo: Repository, p: RebasePoints, r: RebaseRequest): { title: BStr; list: TodoItem[] } {
  const abbrev = (oid: Oid): BStr => revisions(repo).abbrev(oid);
  const list = planRebase(repo, {
    upstream: p.upstream, onto: p.onto, rootOnto: r.root && r.onto !== null, head: p.head, branch: p.branch, restrict: p.restrict, keepEmpty: r.keepEmpty,
    reapply: r.reapply ?? r.keepBase, merges: r.merges, autosquash: r.autosquash, execs: r.execs, updateRefs: r.updateRefs, quiet: r.options.quiet,
  });
  const n = list.filter((t) => t.kind !== "comment").length;
  const range = p.upstream === null ? abbrev(p.head) : `${abbrev(p.restrict ?? p.upstream)}..${abbrev(p.head)}`;
  return { title: `Rebase ${range} onto ${abbrev(p.onto)} (${n} command${n === 1 ? "" : "s"})`, list };
}

/** Picks that would change nothing are done already. Returns how many lines that makes, and where they lead. */
function countDone(repo: Repository, list: readonly TodoItem[], onto: Oid): { from: Oid; count: number } {
  let from = onto;
  let count = 0;
  for (const t of list) {
    if (t.kind !== "comment" && t.kind !== "noop" && t.kind !== "drop") {
      if (t.kind !== "pick" || t.oid === null || repo.node(t.oid).parents[0] !== from) break;
      from = t.oid;
    }
    count++;
  }
  return { from, count };
}
