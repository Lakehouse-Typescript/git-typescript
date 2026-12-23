import { runGit } from "../cli/nested.js";
import type { Oid } from "../objects/hash.js";
import { isGitlink } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { exists, readDirOrEmpty } from "../util/fsutil.js";
import type { Output } from "../util/io.js";
import { inParallel, type Job } from "../util/parallel.js";
import { changedSubmodules, type ChangedSubmodule } from "./changed.js";
import { isActiveSubmodule, submodules, type RecurseMode } from "./modules.js";
import { openSubmoduleStore, submoduleEnvChanges } from "./repo.js";

export interface SubmoduleFetch {
  /** New values of the superproject's refs, and all it knew before. */
  news: readonly Oid[];
  before: readonly Oid[];
  /** Options that every fetch gets. */
  args: readonly BStr[];
  /** Asked for on the command line or in the configuration of the superproject. */
  mode: RecurseMode | null;
  /** For submodules without a setting of their own. */
  fallback: RecurseMode;
  /** Path of the superproject itself, as the user sees it. */
  prefix: BStr;
  quiet: boolean;
  jobs: number;
}

interface Task {
  path: BStr;
  name: BStr;
  store: Repository;
  how: "yes" | "on-demand";
  /** The superproject commit that mentions it when it is not in the index. */
  commit: Oid | null;
}

/** Fetch in the submodules that need it. False when something went wrong. */
export function fetchSubmodules(repo: Repository, o: SubmoduleFetch): Promise<boolean> {
  return new FetchAll(repo, o).run();
}

class FetchAll {
  private readonly changed: Map<BStr, ChangedSubmodule>;
  private readonly seen = new Set<BStr>();
  /** Submodules whose usual fetch did not bring some commits. */
  private readonly again: { task: Task; oids: Oid[] }[] = [];
  private readonly failed: BStr[] = [];
  private ok = true;
  private readonly tasks: Generator<Task>;

  constructor(
    private readonly repo: Repository,
    private readonly o: SubmoduleFetch,
  ) {
    // Looking through history for submodules is a waste in repositories without any.
    const some = submodules(repo).all.length > 0 || exists(repo.ctx.fs, `${repo.commonDir}/modules`);
    this.changed = o.news.length && some ? changedSubmodules(repo, o.news, o.before) : new Map();
    for (const [name, s] of this.changed) {
      const store = openSubmoduleStore(repo, s.path, name);
      if (store && hasAll(store, s.oids)) this.changed.delete(name);
    }
    this.tasks = this.list();
  }

  async run(): Promise<boolean> {
    const { repo, o, failed } = this;
    await inParallel(repo.ctx, o.jobs, "submodule/parallel/fetch", () => this.next());
    if (failed.length) repo.ctx.err(`Errors during submodule fetch:\n${failed.map((n) => `\t${n}\n`).join("")}`);
    return this.ok;
  }

  private next(): Job | null {
    const { repo, o } = this;
    const { value: t } = this.tasks.next();
    if (t) {
      return {
        run: (err) => {
          if (!o.quiet) err.write(`Fetching submodule ${o.prefix}${t.path}${t.commit === null ? "" : ` at commit ${revisions(repo).abbrev(t.commit)}`}\n`);
          return this.fetch(t, t.how, [], err);
        },
        done: (status) => this.settle(t, status),
      };
    }
    const more = this.again.shift();
    if (!more) return null;
    return {
      run: async (err) => {
        const r = await runGit(repo.ctx, ["submodule--helper", "get-default-remote", more.task.path], { cwd: repo.top, stderr: err });
        return this.fetch(more.task, "on-demand", [r.stdout.trim(), ...more.oids], err);
      },
      done: (status) => {
        if (status !== 0) this.fail(more.task);
      },
    };
  }

  private fail(t: Task): void {
    this.ok = false;
    this.failed.push(t.name);
  }

  private settle(t: Task, status: number): void {
    if (status !== 0) this.fail(t);
    const s = this.changed.get(t.name);
    if (!s) return;
    t.store.odb.refresh();
    const oids = [...s.oids].filter((x) => !t.store.odb.has(x));
    if (oids.length) this.again.push({ task: t, oids });
  }

  private async fetch(t: Task, fallback: RecurseMode, what: readonly BStr[], err: Output): Promise<number> {
    const { repo, o } = this;
    const env = { ...submoduleEnvChanges(null), GIT_DIR: "." };
    // What is in the work tree now need not be the submodule of that commit.
    const args = [...(t.commit === null ? [] : ["--work-tree=."]), "fetch", ...o.args, "--recurse-submodules-default", fallback, `--submodule-prefix=${o.prefix}${t.path}/`, ...what];
    const cwd = t.store.gitDir;
    return (await runGit(repo.ctx, args, { cwd, env, stdout: "inherit", stderr: err, shown: { cwd, env } })).status;
  }

  /** Those in the index first, then others that new commits brought. */
  private *list(): Generator<Task> {
    const { repo, o, changed, seen } = this;
    const { ctx } = repo;
    for (const e of repo.readIndex().entries) {
      if (!isGitlink(e.mode) || e.stage > 1) continue;
      const sub = submodules(repo).byPath(e.path);
      const name = sub?.name ?? e.path;
      const mode = o.mode ?? sub?.fetchRecurse ?? o.fallback;
      if (mode === "no" || (mode === "on-demand" && !changed.has(name))) continue;
      const store = openSubmoduleStore(repo, e.path, name);
      if (!store) {
        const dir = `${repo.workTree ?? repo.top}/${e.path}`;
        if (ctx.fs.stat(dir) && !readDirOrEmpty(ctx.fs, dir).length) continue;
        this.ok = false;
        ctx.err(`Could not access submodule '${e.path}'\n`);
        continue;
      }
      seen.add(name);
      yield { path: e.path, name, store, how: mode, commit: null };
    }
    for (const [name, s] of changed) {
      if (seen.has(name) || !isActiveSubmodule(repo, s.path, name)) continue;
      const mode = o.mode ?? submodules(repo).byName(name)?.fetchRecurse ?? o.fallback;
      if (mode === "no") continue;
      const store = openSubmoduleStore(repo, s.path, name);
      if (store) yield { path: s.path, name, store, how: mode, commit: s.commit };
      else ctx.err(`Could not access submodule '${s.path}' at commit ${revisions(repo).abbrev(s.commit)}\n`);
    }
  }
}

/** Whether these commits are here and part of the history that is kept. */
function hasAll(store: Repository, oids: ReadonlySet<Oid>): boolean {
  if (![...oids].every((x) => store.odb.has(x) && store.odb.typeOf(x) === "commit")) return false;
  const tips = store.refs.list().flatMap((r) => (r.oid === null ? [] : [r.oid]));
  const head = store.head();
  if (head !== null) tips.push(head);
  return !!walkCommits(store, { include: [...oids], exclude: tips.flatMap((x) => store.peelTo(x, "commit") ?? []) }).next().done;
}
