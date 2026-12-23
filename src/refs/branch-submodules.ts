import { isActiveSubmodule, submodulesAt } from "../submodule/modules.js";
import { openSubmoduleStore } from "../submodule/repo.js";
import { Repository } from "../repository.js";
import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { MemoryOutput, type Output } from "../util/io.js";
import { branchName, branchPoint, newBranchName, trackSetting, writeBranch, type CreateBranchOptions } from "./branch.js";
import { setUpTracking } from "./tracking.js";

interface Target {
  path: BStr;
  repo: Repository | null;
  oid: Oid;
}

/** Make a branch here and, at the commits recorded at its starting point, in every active submodule. */
export function createBranchEverywhere(repo: Repository, text: BStr, start: BStr, o: CreateBranchOptions): void {
  const at = branchPoint(repo, start, o.track === "direct");
  createBranchBelow(repo, text, at.commit, start, at.ref, o);
}

/** The same with the commit and the branch to follow already known. `dryRun` only finds out whether it would work. */
export function createBranchBelow(repo: Repository, text: BStr, commit: Oid, start: BStr, ref: BStr | null, o: CreateBranchOptions, dryRun = false): void {
  const track = trackSetting(repo, o.track);
  const name = branchName(repo, text) ?? text;
  const subs = targets(repo, commit);
  for (const s of subs) {
    if (s.repo) continue;
    throw new GitError("NOT_FOUND", `submodule '${s.path}': unable to find submodule`, {
      advice: `You may try updating the submodules using 'git checkout --no-recurse-submodules ${start} && git submodule update --init'`,
    });
  }
  const failed = (s: Target): Error => fatal(`submodule '${s.path}': cannot create branch '${name}'`);
  if (subs.length) repo.ctx.stdout.flush();
  for (const s of subs) {
    if (!inside(repo, s, true, (sub) => createBranchBelow(sub, name, s.oid, s.oid, ref, o, true))) throw failed(s);
  }
  newBranchName(repo, name, o.force);
  if (dryRun) return;
  writeBranch(repo, name, commit, start, o);
  if (ref !== null && !setUpTracking(repo, name, ref, track, o.quiet)) throw new ExitError(1);
  for (const s of subs) {
    const done = inside(repo, s, false, (sub) => {
      if (!o.quiet) sub.ctx.out(`creating branch '${name}'\n`);
      createBranchBelow(sub, name, s.oid, s.oid, ref, o);
    });
    if (!done) throw failed(s);
  }
}

function targets(repo: Repository, commit: Oid): Target[] {
  const out: Target[] = [];
  const known = submodulesAt(repo, commit);
  const walk = (tree: Oid, prefix: BStr): void => {
    for (const e of repo.tree(tree)) {
      const path = prefix + e.name;
      if (e.mode === 0o040000) walk(e.oid, path + "/");
      else if (e.mode === 0o160000) {
        const name = known.byPath(path)?.name ?? null;
        if (isActiveSubmodule(repo, path, name)) out.push({ path, repo: openSubmoduleStore(repo, path, name), oid: e.oid });
      }
    }
  };
  if (known.all.length) walk(repo.node(commit).tree, "");
  return out;
}

/** Holds output back until it is flushed, as a program does with its stdout but not with its stderr. */
class Held extends MemoryOutput {
  constructor(private readonly to: Output) {
    super();
  }
  override flush(): void {
    this.to.write(this.bytes());
    this.clear();
  }
}

/** Work in a submodule, with what it prints shown under its name. False when it failed. */
function inside(repo: Repository, s: Target, silent: boolean, f: (sub: Repository) => void): boolean {
  const { ctx } = repo;
  const said = new MemoryOutput();
  const own = s.repo!.ctx.derive({ stdout: new Held(said), stderr: said });
  let ok = true;
  try {
    f(Repository.discover(own));
  } catch (e) {
    ok = false;
    if (e instanceof GitError) {
      own.report("fatal: ", e.message);
      if (e.advice !== null) own.hint(e.advice);
    } else if (!(e instanceof ExitError)) throw e;
  }
  own.stdout.flush();
  const named = said.text().replace(/[^\n]*\n|[^\n]+$/g, (l) => `submodule '${s.path}': ${l}`);
  if (!ok) {
    ctx.stdout.flush();
    ctx.err(named);
  } else if (!silent) ctx.out(named);
  return ok;
}
