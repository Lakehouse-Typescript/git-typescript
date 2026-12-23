import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { walkCommits } from "../revision/graph.js";
import type { PushUpdate } from "../transport/push-match.js";
import type { Remote } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { changedSubmodules, type ChangedSubmodule } from "./changed.js";
import { openSubmodule } from "./repo.js";
import { gitInside } from "./run.js";

/** check: refuse when others could not get a submodule commit. on-demand: push those first. only: push just those. */
export type PushRecursion = "check" | "on-demand" | "only";

export interface SubmodulePush {
  how: PushRecursion;
  remote: Remote;
  /** Repeated in the submodules when the remote has a name. */
  refspecs: readonly BStr[];
  dryRun: boolean;
  options: readonly BStr[];
}

/** See to it that the submodule commits which the pushed history needs can be had by others. */
export async function pushSubmodules(repo: Repository, updates: readonly PushUpdate[], o: SubmodulePush): Promise<void> {
  if (!repo.workTree) return;
  const { ctx } = repo;
  if (o.how !== "check") {
    const failed: BStr[] = [];
    for (const s of unpushed(repo, updates, o.remote)) {
      ctx.err(`Pushing submodule '${s.path}'\n`);
      if (await pushOne(repo, s.path, o)) continue;
      ctx.err(`Unable to push submodule '${s.path}'\n`);
      failed.push(s.path);
    }
    if (failed.length) throw fatal("failed to push all needed submodules", "REMOTE_ERROR");
    if (o.dryRun) return;
  }
  const left = unpushed(repo, updates, o.remote);
  if (!left.length) return;
  ctx.err(`The following submodule paths contain changes that can\nnot be found on any remote:\n${left.map((s) => `  ${s.path}\n`).join("")}\nPlease try\n\n\tgit push --recurse-submodules=on-demand\n\nor cd to the path and use\n\n\tgit push\n\nto push them to a remote.\n\n`);
  throw fatal("Aborting.", "REMOTE_ERROR");
}

/** Submodules with commits that no remote-tracking ref of theirs contains. */
function unpushed(repo: Repository, updates: readonly PushUpdate[], remote: Remote): ChangedSubmodule[] {
  const tips = updates.filter((u) => !isNullOid(u.new)).map((u) => u.new);
  const known = repo.refs.list(`refs/remotes/${remote.name}/`).flatMap((r) => r.oid ?? []);
  return [...changedSubmodules(repo, tips, known).values()].filter((s) => {
    const sub = openSubmodule(repo, s.path);
    if (!sub) return false;
    const oids = [...s.oids];
    for (const oid of oids) {
      const type = sub.odb.typeOf(oid);
      if (type !== null && type !== "commit") throw fatal(`submodule entry '${s.path}' (${oid}) is a ${type}, not a commit`);
    }
    // Commits that are missing here cannot be pushed from here.
    if (!oids.every((x) => sub.odb.has(x))) return false;
    const heads = sub.refs.list("refs/").flatMap((r) => (r.oid === null ? [] : [{ name: r.name, commit: sub.peelTo(r.oid, "commit") }]));
    const theirs = heads.flatMap((r) => (r.name.startsWith("refs/remotes/") && r.commit !== null ? [r.commit] : []));
    if (!theirs.length) return false;
    const all = [...heads.flatMap((r) => r.commit ?? []), ...(sub.head() === null ? [] : [sub.head()!])];
    if (!walkCommits(sub, { include: oids, exclude: all }).next().done) return false;
    return !walkCommits(sub, { include: oids, exclude: theirs }).next().done;
  });
}

async function pushOne(repo: Repository, path: BStr, o: SubmodulePush): Promise<boolean> {
  const args: BStr[] = [];
  if (o.remote.configured) {
    args.push(o.remote.name, ...o.refspecs);
    const r = await gitInside(repo, path, ["submodule--helper", "push-check", repo.headRef() ?? "HEAD", ...args], { stdout: "inherit", stderr: "inherit" });
    if (r.status !== 0) throw fatal(`process for submodule '${path}' failed`, "REMOTE_ERROR");
  }
  const r = await gitInside(repo, path, ["push", "--recurse-submodules=only-is-on-demand", ...(o.dryRun ? ["--dry-run"] : []), ...o.options.map((x) => `--push-option=${x}`), ...args], { stdout: "inherit", stderr: "inherit" });
  return r.status === 0;
}
