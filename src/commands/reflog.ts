import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { runBuiltin } from "../cli/run.js";
import { isNullOid, isOid } from "../objects/hash.js";
import { pruneReflog, ReflogExpirer, type EditOptions, type ExpireOptions } from "../refs/expire.js";
import { isRootRef, isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { approxidate, parseExpiry } from "../util/date.js";
import { fatal, GitError } from "../util/errors.js";
import { listWorktrees } from "../worktree/linked.js";

const SHOW = "git reflog [show] [<log-options>] [<ref>]";
const LIST = "git reflog list";
const EXISTS = "git reflog exists <ref>";
const WRITE = "git reflog write <ref> <old-oid> <new-oid> <message>";
const DELETE = "git reflog delete [--rewrite] [--updateref]\n                  [--dry-run | -n] [--verbose] <ref>@{<specifier>}...";
const DROP = "git reflog drop [--all [--single-worktree] | <refs>...]";
const EXPIRE = "git reflog expire [--expire=<time>] [--expire-unreachable=<time>]\n                  [--rewrite] [--updateref] [--stale-fix]\n                  [--dry-run | -n] [--verbose] [--all [--single-worktree] | <refs>...]";

export async function reflog(c: Invocation): Promise<number> {
  let run: ((args: BStr[]) => number | Promise<number>) | null = null;
  const p = new Options(c.ctx, [SHOW, LIST, EXISTS, WRITE, DELETE, DROP, EXPIRE]);
  const subs: Record<string, (c: Invocation, args: BStr[]) => number | Promise<number>> = { show, list, exists, write, delete: remove, drop, expire };
  for (const [name, f] of Object.entries(subs)) p.sub(name, () => (run = (a) => f(c, a)));
  const rest = p.parse(c.args, { subOptional: true, keepDashDash: true, keepUnknown: true });
  return (run ?? ((a: BStr[]) => show(c, a)))(rest);
}

function show(c: Invocation, args: BStr[]): Promise<number> {
  const rest = new Options(c.ctx, [SHOW]).parse(args, { keepDashDash: true, keepUnknown: true });
  return runBuiltin(c.ctx, "log", ["-g", "--abbrev-commit", "--pretty=oneline", ...rest]);
}

function list(c: Invocation, args: BStr[]): number {
  const rest = new Options(c.ctx, [LIST]).parse(args);
  if (rest.length) {
    c.ctx.error(`list does not accept arguments: '${rest[0]}'`);
    return 255;
  }
  for (const name of c.repo.refs.backend.listReflogs()) c.ctx.out(name + "\n");
  return 0;
}

function exists(c: Invocation, args: BStr[]): number {
  const p = new Options(c.ctx, [EXISTS]);
  const name = p.parse(args)[0];
  if (name === undefined) throw p.usageError();
  if (!isValidRefName(name, { onelevel: true })) throw fatal(`invalid ref format: ${name}`);
  return c.repo.refs.hasReflog(name) ? 0 : 1;
}

function write(c: Invocation, args: BStr[]): number {
  const { repo } = c;
  const p = new Options(c.ctx, [WRITE]);
  const rest = p.parse(args);
  if (rest.length !== 4) throw p.usageError();
  const [name, from, to, message] = rest as [BStr, BStr, BStr, BStr];
  if (!isRootRef(name) && !isValidRefName(name)) throw fatal(`invalid reference name: ${name}`);
  const object = (oid: BStr, what: string): void => {
    if (!isOid(oid, repo.algo)) throw fatal(`invalid ${what} object ID: '${oid}'`);
    if (!isNullOid(oid) && !repo.odb.has(oid)) throw fatal(`${what} object '${oid}' does not exist`);
  };
  object(from, "old");
  object(to, "new");
  try {
    repo.refs.addReflog(name, { old: from, new: to, message });
  } catch (e) {
    throw e instanceof GitError ? new GitError(e.code, `cannot commit reflog update: ${e.message}`, { cause: e.cause }) : e;
  }
  return 0;
}

function editOptions(p: Options, o: EditOptions): void {
  p.bool("n,dry-run", "do not actually prune any entries", (v) => (o.dryRun = v));
  p.bool("rewrite", "rewrite the old SHA1 with the new SHA1 of the entry that now precedes it", (v) => (o.rewrite = v));
  p.bool("updateref", "update the reference to the value of the top reflog entry", (v) => (o.updateRef = v));
  p.bool("verbose", "print extra information on screen", (v) => (o.verbose = v));
}

function remove(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  const o: EditOptions = {};
  const p = new Options(ctx, [DELETE]);
  editOptions(p, o);
  const specs = p.parse(args);
  if (!specs.length) {
    ctx.error("no reflog specified to delete");
    return 255;
  }
  let status = 0;
  for (const spec of specs) {
    const at = spec.indexOf("@{");
    if (at < 0) {
      ctx.error(`not a reflog: ${spec}`);
      status = 255;
      continue;
    }
    const log = revisions(c.repo).findLog(spec.slice(0, at));
    if (!log) {
      ctx.error(`no reflog for '${spec}'`);
      status = 255;
      continue;
    }
    const which = spec.slice(at + 2);
    const entries = c.repo.refs.reflog(log.ref);
    const n = /^(\d+)\}/.exec(which);
    const time = n ? 0 : approxidate(which.replace(/\}.*/s, ""), ctx.clock).time;
    const target = n ? entries.length - 1 - Number(n[1]) : entries.findLastIndex((e) => e.time <= time);
    let i = 0;
    pruneReflog(c.repo, log.ref, () => i++ === target, o);
  }
  return status;
}

/** Logs of this worktree, or of all of them. */
function* everyLog(repo: Repository, single: boolean): Generator<BStr> {
  const seen = new Set<BStr>();
  for (const w of single ? [null] : listWorktrees(repo)) {
    const current = w === null || w.current;
    const { backend } = current ? repo.refs : repo.openRefs(w.gitDir);
    for (const name of backend.listReflogs()) {
      const shared = name.startsWith("refs/") && !/^refs\/(worktree|bisect|rewritten)\//.test(name);
      const full = current || shared ? name : w.id === null ? `main-worktree/${name}` : `worktrees/${w.id}/${name}`;
      if (seen.has(full)) continue;
      seen.add(full);
      yield full;
    }
  }
}

function drop(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  let all = false;
  let single = false;
  const p = new Options(ctx, [DROP]);
  p.bool("all", "drop the reflogs of all references", (v) => (all = v));
  p.bool("single-worktree", "drop reflogs from the current worktree only", (v) => (single = v));
  const names = p.parse(args);
  if (names.length && all) {
    ctx.err("usage: references specified along with --all\n");
    return 129;
  }
  const { repo } = c;
  if (all) for (const name of [...everyLog(repo, single)]) repo.refs.dropReflog(name);
  let status = 0;
  for (const name of names) {
    const log = revisions(repo).findLog(name);
    if (log) repo.refs.dropReflog(log.ref);
    else {
      ctx.error(`reflog could not be found: '${name}'`);
      status = 255;
    }
  }
  return status;
}

function expire(c: Invocation, args: BStr[]): number {
  const { ctx } = c;
  const o: ExpireOptions = {};
  let all = false;
  let single = false;
  const time = (option: string) => (v: BStr): number => {
    const t = parseExpiry(v, ctx.clock);
    if (t === null) throw fatal(`invalid timestamp '${v}' given to '--${option}'`);
    return t;
  };
  const p = new Options(ctx, [EXPIRE]);
  editOptions(p, o);
  p.str("expire", "timestamp", "prune entries older than the specified time", (v) => (o.before = time("expire")(v!)), { noNeg: true });
  p.str("expire-unreachable", "timestamp", "prune entries older than <time> that are not reachable from the current tip of the branch", (v) => (o.unreachableBefore = time("expire-unreachable")(v!)), { noNeg: true });
  p.bool("stale-fix", "prune any reflog entries that point to broken commits", (v) => (o.staleFix = v));
  p.bool("all", "process the reflogs of all references", (v) => (all = v));
  p.bool("single-worktree", "limits processing to reflogs from the current worktree only", (v) => (single = v));
  const names = p.parse(args);
  const { repo } = c;
  const expirer = new ReflogExpirer(repo, o);
  if (o.staleFix && o.verbose) ctx.out("Marking reachable objects...\n");
  for (const name of all ? [...everyLog(repo, single)] : []) {
    try {
      expirer.expire(name);
    } catch (e) {
      // The log of a damaged ref is what it can be mended from.
      if (!(e instanceof GitError) || e.code !== "REF_INVALID") throw e;
    }
  }
  let status = 0;
  for (const name of names) {
    const log = revisions(repo).findLog(name);
    if (log) expirer.expire(log.ref);
    else {
      ctx.error(`reflog could not be found: '${name}'`);
      status = 255;
    }
  }
  return status;
}
