import { childEnv } from "../cli/main.js";
import type { Oid } from "../objects/hash.js";
import { promisedObjects } from "../objects/promised.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

/** Lazy fetches that start lazy fetches go this deep. */
const MAX_DEPTH = 5;
const DEPTH = "GIT_INTERNAL_LAZY_FETCH_DEPTH";

/** Remotes that hold the objects a partial clone left out, in the order to ask them. */
export function promisorRemotes(repo: Repository): BStr[] {
  const { config } = repo;
  const own = config.get("extensions.partialclone");
  const names = config.subsections("remote").filter((n) => n === own || config.bool(`remote.${n}.promisor`) || config.get(`remote.${n}.partialclonefilter`) !== null);
  // The one named by the repository format is asked last.
  return own === null ? names : [...names.filter((n) => n !== own), own];
}

export function lazyFetchAllowed(repo: Repository): boolean {
  return !repo.ctx.envBool("GIT_NO_LAZY_FETCH", false);
}

/** Objects looked up one at a time: fetch those that a promisor remote may have. */
export function fetchOnDemand(repo: Repository, oids: readonly Oid[]): boolean {
  if (!lazyFetchAllowed(repo)) return false;
  return fetchPromised(repo, oids);
}

/**
 * Get missing objects from the promisor remotes, one remote after the other.
 * True when any arrived; dies when an object stays away that a remote had promised.
 */
export function fetchPromised(repo: Repository, oids: readonly Oid[]): boolean {
  if (!oids.length) return true;
  const remotes = [...new Set([...repo.acceptedPromisors, ...promisorRemotes(repo)])];
  if (!remotes.length) return false;
  let left = [...oids];
  if (startable(repo)) {
    for (const name of remotes) {
      if (ask(repo, name, left)) return true;
      repo.odb.refresh();
      left = left.filter((o) => !repo.odb.has(o, true));
      if (!left.length) return true;
    }
  }
  const promised = promisedObjects(repo);
  for (const o of left) if (promised.has(o)) throw fatal(`could not fetch ${o} from promisor remote`);
  return left.length < oids.length;
}

function startable(repo: Repository): boolean {
  const { ctx } = repo;
  if (!lazyFetchAllowed(repo)) {
    ctx.warning("lazy fetching disabled; some objects may not be available");
    return false;
  }
  const depth = depthOf(repo);
  if (depth < MAX_DEPTH) return true;
  ctx.warning(`too many nested lazy fetches (${depth}); is a promisor remote pointing at the repository itself?`);
  return false;
}

function depthOf(repo: Repository): number {
  const v = repo.ctx.env[DEPTH];
  if (v === undefined) return 0;
  if (!/^\d+$/.test(v)) throw fatal(`failed to parse ${DEPTH}`);
  return Number(v);
}

function ask(repo: Repository, remote: BStr, oids: readonly Oid[]): boolean {
  const { ctx } = repo;
  if (!ctx.platform.processes) {
    const what = oids.length === 1 ? `object ${oids[0]} is` : `${oids.length} objects are`;
    const advice = `This platform gets objects with a fetch of their own:\n  git fetch ${remote} <object>...\nor all of them at once:\n  git fetch --refetch --no-filter ${remote}`;
    throw new GitError("UNSUPPORTED", `${what} still at the remote '${remote}'`, { advice });
  }
  const argv = ["git", "-c", "fetch.negotiationAlgorithm=noop", "fetch", remote, "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin"];
  if (repo.config.bool("promisor.quiet")) argv.push("--quiet");
  const more = { [DEPTH]: String(depthOf(repo) + 1) };
  const r = ctx.run(argv, {
    cwd: ctx.cwd,
    env: { ...childEnv(ctx), GIT_DIR: repo.gitDir, ...more },
    stdin: unbin(oids.map((o) => o + "\n").join("")),
    stdout: "inherit",
    stderr: "inherit",
    traceAs: { cls: "?", env: more },
  });
  ctx.trace.data("promisor", "fetch_count", oids.length);
  repo.odb.refresh();
  return r.status === 0;
}
