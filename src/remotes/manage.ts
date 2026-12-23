import { moveRefs } from "../refs/move-tree.js";
import type { Repository } from "../repository.js";
import { innerGit } from "../transport/inner.js";
import { parseRefspecs, sourcesOf } from "../transport/refspec.js";
import { isValidRemoteName, remotesOf, type Remote } from "../transport/remote.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { trackingBranches } from "./branches.js";
import { deleteRefs } from "./prune.js";
import { changeSetting, knownRemote, trackBranches } from "./settings.js";

export interface AddOptions {
  url: BStr;
  /** Branches to fetch; none for all of them. */
  track: BStr[];
  master: BStr | null;
  tags: boolean | null;
  mirror: "none" | "fetch" | "push" | "both";
  fetch: boolean;
}

export async function addRemote(repo: Repository, name: BStr, o: AddOptions): Promise<number> {
  const { ctx } = repo;
  if (o.master !== null && o.mirror !== "none") throw fatal("specifying a master branch makes no sense with --mirror", "INVALID_ARGUMENT");
  if (o.track.length && o.mirror === "push") throw fatal("specifying branches to track makes sense only with fetch mirrors", "INVALID_ARGUMENT");
  refuseTaken(repo, name);
  checkName(name);
  for (const r of remotesOf(repo).all()) {
    if (name.startsWith(`${r.name}/`)) throw fatal(`remote name '${name}' is a subset of existing remote '${r.name}'`, "INVALID_ARGUMENT");
    if (r.name.startsWith(`${name}/`)) throw fatal(`remote name '${name}' is a superset of existing remote '${r.name}'`, "INVALID_ARGUMENT");
  }
  changeSetting(repo, `remote.${name}.url`, o.url);
  if (o.mirror !== "push") {
    const mirror = o.mirror !== "none";
    trackBranches(repo, name, { branches: o.track.length ? o.track : ["*"], mirror, add: true });
  }
  if (o.mirror === "push" || o.mirror === "both") changeSetting(repo, `remote.${name}.mirror`, "true");
  if (o.tags !== null) changeSetting(repo, `remote.${name}.tagOpt`, o.tags ? "--tags" : "--no-tags");
  repo.reloadConfig();
  if (o.fetch && !(await fetchNew(repo, name))) return 1;
  if (o.master !== null) {
    const head = `refs/remotes/${name}/HEAD`;
    try {
      repo.refs.setSymref(head, `refs/remotes/${name}/${o.master}`, { message: "remote add" });
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.error(e.message);
      ctx.error(`Could not setup master '${o.master}'`);
      return 1;
    }
  }
  return 0;
}

async function fetchNew(repo: Repository, name: BStr): Promise<boolean> {
  const { ctx } = repo;
  ctx.out(`Updating ${name}\n`);
  ctx.stdout.flush();
  const r = await innerGit(ctx, ["fetch", name], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  if (r.status === 0) return true;
  ctx.error(`Could not fetch ${name}`);
  return false;
}

function refuseTaken(repo: Repository, name: BStr): void {
  if (name === "" || !remotesOf(repo).get(name)?.local) return;
  repo.ctx.error(`remote ${name} already exists.`);
  throw new ExitError(3);
}
function checkName(name: BStr): void {
  if (name === "" || !isValidRemoteName(name)) throw fatal(`'${name}' is not a valid remote name`, "INVALID_ARGUMENT");
}

/** Rename a remote with its settings, tracking refs and what branches say about it. */
export function renameRemote(repo: Repository, from: BStr, to: BStr, o: { progress: boolean }): number {
  const { ctx } = repo;
  const remote = knownRemote(repo, from, `No such remote: '${from}'`);
  if (from === to && remote.origin !== "config") {
    adopt(repo, remote);
    return 0;
  }
  refuseTaken(repo, to);
  checkName(to);
  if (!renameSection(repo, `remote.${from}`, `remote.${to}`)) {
    ctx.error(`Could not rename config section 'remote.${from}' to 'remote.${to}'`);
    return 1;
  }
  const oldRoom = `:refs/remotes/${from}/`;
  const specs = remote.fetchRaw.map((s) => (s.includes(oldRoom) ? s.replace(oldRoom, `:refs/remotes/${to}/`) : null));
  const moves = specs.some((s) => s !== null);
  if (moves) moveTracking(repo, from, to, o.progress);
  if (remote.fetchRaw.length) {
    const key = `remote.${to}.fetch`;
    changeSetting(repo, key, null, { all: true });
    for (const [i, s] of specs.entries()) {
      if (s === null) ctx.warning(`Not updating non-default fetch refspec\n\t${remote.fetchRaw[i]}\n\tPlease update the configuration manually if necessary.`);
      changeSetting(repo, key, s ?? remote.fetchRaw[i]!, { append: true });
    }
  }
  for (const b of trackingBranches(repo)) {
    if (b.remote === from) changeSetting(repo, `branch.${b.name}.remote`, to);
    if (b.pushRemote === from) changeSetting(repo, `branch.${b.name}.pushRemote`, to);
  }
  pushDefault(repo, from, to);
  repo.reloadConfig();
  return 0;
}

function moveTracking(repo: Repository, from: BStr, to: BStr, progress: boolean): void {
  const { ctx } = repo;
  try {
    moveRefs(repo, `refs/remotes/${from}/`, `refs/remotes/${to}/`, { progress });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(`renaming remote references failed: ${e.message}`);
    if (/' exists; cannot create '/.test(e.message)) ctx.hint(CONFLICT);
    throw new ExitError(128);
  }
}

function renameSection(repo: Repository, from: BStr, to: BStr | null): boolean {
  try {
    return repo.configFile.renameSection(from, to);
  } catch (e) {
    if (!(e instanceof GitError) || e.code !== "LOCKED") throw e;
    repo.ctx.error(`could not lock config file ${repo.configFile.shown}`);
    return false;
  }
}

const CONFLICT = `The remote you are trying to rename has conflicting references in the
new target refspec. This is most likely caused by you trying to nest
a remote into itself, e.g. by renaming 'parent' into 'parent/child'
or by unnesting a remote, e.g. the other way round.

If that is the case, you can address this by first renaming the
remote to a different name.`;

/** Move a remote from one of the old kinds of files into the configuration. */
function adopt(repo: Repository, r: Remote): void {
  const file = repo.configFile;
  for (const u of r.urls) file.add(`remote.${r.name}.url`, u);
  for (const s of r.pushRaw) file.add(`remote.${r.name}.push`, s);
  for (const s of r.fetchRaw) file.add(`remote.${r.name}.fetch`, s);
  removeFile(repo.ctx.fs, repo.gitPath(`${r.origin}/${r.name}`));
  repo.reloadConfig();
}

/** remote.pushDefault of this repository follows a remote that is renamed (`to`) or goes with it (null). */
function pushDefault(repo: Repository, from: BStr, to: BStr | null): void {
  const e = repo.config.entry("remote.pushdefault");
  if (e?.value === from && (e.scope === "local" || e.scope === "worktree")) changeSetting(repo, "remote.pushDefault", to);
}

export function removeRemote(repo: Repository, name: BStr): number {
  const { ctx, refs } = repo;
  const remote = knownRemote(repo, name, `No such remote: '${name}'`);
  for (const b of trackingBranches(repo)) {
    const drop = (key: string): void => void repo.configFile.edit(`branch.${b.name}.${key}`, null, { all: true });
    if (b.remote === name) for (const key of ["remote", "merge"]) drop(key);
    if (b.pushRemote === name) drop("pushRemote");
  }
  pushDefault(repo, name, null);

  const others = remotesOf(repo).all().filter((r) => r.name !== name).map((r) => r.fetchSpecs);
  const specs = parseRefspecs(remote.fetchRaw, "fetch");
  const kept: BStr[] = [];
  const gone: BStr[] = [];
  for (const r of refs.list("", { broken: true })) {
    if (!sourcesOf(specs, r.name).length || others.some((s) => sourcesOf(s, r.name).length)) continue;
    if (r.name.startsWith("refs/remotes/")) gone.push(r.name);
    else if (r.name.startsWith("refs/heads/")) kept.push(r.name.slice(11));
  }
  let status = deleteRefs(repo, gone, "remote: remove") ? 0 : 1;
  if (kept.length) {
    ctx.err(
      kept.length === 1
        ? "Note: A branch outside the refs/remotes/ hierarchy was not removed;\nto delete it, use:\n"
        : "Note: Some branches outside the refs/remotes/ hierarchy were not removed;\nto delete them, use:\n",
    );
    for (const b of kept) ctx.err(`  git branch -d ${b}\n`);
  }
  if (!status && !renameSection(repo, `remote.${name}`, null)) {
    ctx.error(`Could not remove config section 'remote.${name}'`);
    status = 1;
  }
  repo.reloadConfig();
  return status;
}
