import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { fetchRefs } from "./query.js";

/** Branches that a remote's HEAD may stand for. */
export function headCandidates(theirs: readonly RemoteRef[]): BStr[] {
  const head = theirs.find((r) => r.name === "HEAD");
  if (!head || isNullOid(head.oid)) return [];
  if (head.target !== undefined) return head.target.startsWith("refs/heads/") ? [head.target.slice(11)] : [];
  return theirs.filter((r) => r.name.startsWith("refs/heads/") && r.oid === head.oid).map((r) => r.name.slice(11));
}

/** Point refs/remotes/<name>/HEAD to a branch; null asks the remote for it. */
export async function setRemoteHead(repo: Repository, name: BStr, branch: BStr | null): Promise<number> {
  const { ctx, refs } = repo;
  const auto = branch === null;
  let to = branch;
  if (to === null) {
    const [first, ...more] = headCandidates(await fetchRefs(repo, name));
    if (first === undefined) {
      ctx.error("Cannot determine remote HEAD");
      return 1;
    }
    if (more.length) {
      ctx.error("Multiple remote HEAD branches. Please choose one explicitly with:");
      ctx.err([first, ...more].map((b) => `  git remote set-head ${name} ${b}\n`).join(""));
      return 1;
    }
    to = first;
  }
  const room = `refs/remotes/${name}/`;
  const ref = `${room}HEAD`;
  const target = room + to;
  if (!refs.exists(target)) {
    ctx.error(`Not a valid ref: ${target}`);
    return 1;
  }
  const before = refs.symref(ref);
  const detached = before === null ? refs.oid(ref) : null;
  try {
    refs.setSymref(ref, target, { message: "remote set-head" });
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    ctx.error(e.message);
    ctx.error(`Could not set up ${ref}`);
    return 1;
  }
  if (auto) ctx.out(`${headMoved(name, room, before, detached, to)}\n`);
  // Whoever wants the HEAD of the server to be followed blindly does not change it by hand.
  if (repo.config.get(`remote.${name}.followremotehead`)?.toLowerCase() === "always") repo.configFile.set(`remote.${name}.followremotehead`, "warn");
  return 0;
}

function headMoved(name: BStr, room: BStr, before: BStr | null, detached: BStr | null, to: BStr): BStr {
  const head = `'${name}/HEAD'`;
  if (detached !== null) return `${head} was detached at '${detached}' and now points to '${to}'`;
  if (before === null) return `${head} is now created and points to '${to}'`;
  if (!before.startsWith(room)) return `${head} used to point to '${before}' (which is not a remote branch), but now points to '${to}'`;
  const was = before.slice(room.length);
  return was === to ? `${head} is unchanged and points to '${to}'` : `${head} has changed from '${was}' and now points to '${to}'`;
}

export function deleteRemoteHead(repo: Repository, name: BStr): number {
  const ref = `refs/remotes/${name}/HEAD`;
  try {
    const t = repo.refs.transaction();
    t.symrefDelete(ref);
    t.commit();
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    repo.ctx.error(e.message);
    repo.ctx.error(`Could not delete ${ref}`);
    return 1;
  }
  return 0;
}
