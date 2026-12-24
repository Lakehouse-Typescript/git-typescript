import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { refuseUnmerged } from "../commit/unfinished.js";
import type { Index } from "../index/index.js";
import { mergeOneFile as settleFile, type FileState } from "../merge/one-file.js";
import { mergeOptions, mergeVerbosity, strategyOption } from "../merge/options.js";
import { contained, octopus, ort, ours, resolve, type MergeHead, type StrategyInput, type StrategyStatus } from "../merge/strategies.js";
import type { Repository } from "../repository.js";
import { mergeBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { WorkTree } from "../worktree/worktree.js";

/** The strategies as commands: `git merge-<strategy> <base>... -- <head> <other>...`. */

/** Usage text, on standard output when it was asked for. */
function usage(c: Invocation, text: BStr, status = 129): number {
  if (isUsageRequest(c.args)) {
    c.ctx.out(text);
    return 0;
  }
  if (status === 129) c.ctx.err(text);
  else c.ctx.out(text);
  return status;
}

/** Work on the index under its lock and write it back. */
function withIndex<T>(repo: Repository, work: (ix: Index, wt: WorkTree) => T): T {
  const lock = repo.lockIndex();
  try {
    const ix = repo.readIndex();
    const wt = new WorkTree(repo, () => ix);
    wt.refresh(ix);
    const r = work(ix, wt);
    if (ix.changed) ix.writeTo(lock);
    return r;
  } finally {
    lock.rollback();
  }
}

interface Heads {
  bases: BStr[];
  others: BStr[];
  separated: boolean;
}
function split(args: readonly BStr[]): Heads {
  const at = args.indexOf("--");
  return at < 0 ? { bases: [...args], others: [], separated: false } : { bases: args.slice(0, at), others: args.slice(at + 1), separated: true };
}

/** A head the way messages call it: GITHEAD_<id> in the environment knows better names. */
function namedHead(repo: Repository, oid: BStr, typed: BStr): MergeHead {
  return { oid, name: repo.ctx.env[`GITHEAD_${typed}`] ?? typed };
}

function find(repo: Repository, name: BStr, problem: (n: BStr) => GitError): BStr {
  const f = revisions(repo).find(name);
  if (!f) throw problem(name);
  return repo.peelTag(f.oid) ?? f.oid;
}

const noRevision = (n: BStr): GitError => new GitError("NOT_FOUND", `Not a valid object name ${n}`, { exitCode: 2 });

/** These commands do not find their way from a subdirectory. */
function atTop({ repo, ctx }: Invocation): void {
  if (repo.prefix === "") return;
  ctx.err("You need to run this command from the toplevel of the working tree.\n");
  throw new ExitError(1);
}

export function mergeRecursive(c: Invocation): number {
  const { repo, ctx } = c;
  const text = `usage: git ${c.name} <base>... -- <head> <remote> ...\n`;
  if (c.args.length < 4 && !(c.args.length === 3 && c.args[0] === "--")) return usage(c, text);
  const options: BStr[] = [];
  const names: BStr[] = [];
  const { bases, others } = split(c.args);
  for (const b of bases) (b.startsWith("--") ? options : names).push(b.startsWith("--") ? b.slice(2) : b);
  for (const o of options) if (!strategyOption(mergeOptions(repo, { ours: "", theirs: "" }, true), o)) throw fatal(`unknown option --${o}`);
  const oids = names.map((n) => find(repo, n, (x) => fatal(`could not parse object '${x}'`)));
  if (others.length !== 2) throw fatal("not handling anything other than two heads merge.");
  const [head, other] = others.map((n) => namedHead(repo, find(repo, n, (x) => fatal(`could not resolve ref '${x}'`)), n)) as [MergeHead, MergeHead];
  if (mergeVerbosity(repo) > 2) ctx.out(`Merging ${head.name} with ${other.name}\n`);
  const status = withIndex(repo, (ix, wt) => {
    if (ix.unmerged()) throw refuseUnmerged(repo, "Merging");
    const bs = oids.length ? oids : mergeBases(repo, head.oid, other.oid);
    return ort({ repo, ix, wt, bases: bs, head, others: [other], options, plumbing: true }, c.name === "merge-subtree" ? { subtree: "" } : {});
  });
  return status === 2 ? 128 : status;
}

export function mergeOurs(c: Invocation): number {
  if (isUsageRequest(c.args)) return usage(c, "usage: git merge-ours <base>... -- HEAD <remote>...\n");
  const { repo } = c;
  const head = repo.head();
  if (head === null) throw fatal(`your current branch '${(repo.headRef() ?? "").replace("refs/heads/", "")}' does not have any commits yet`, "REVISION_NOT_FOUND");
  const ix = repo.readIndex();
  return ours({ repo, ix, wt: new WorkTree(repo, () => ix), bases: [], head: { oid: head, name: "HEAD" }, others: [], options: [] });
}

/** Strategies that merge file by file take commits after the "--": ours first. */
function byFile(c: Invocation, run: (i: StrategyInput) => StrategyStatus): number {
  if (isUsageRequest(c.args)) return usage(c, `usage: git ${c.name} \n`);
  const { repo } = c;
  atTop(c);
  const { bases, others } = split(c.args);
  const now = repo.head();
  if (now === null) throw noRevision("HEAD");
  const get = (n: BStr): BStr => find(repo, n, noRevision);
  const [head, ...rest] = others.map((n) => namedHead(repo, get(n), n));
  // With many heads each step has bases of its own.
  const options = bases.filter((b) => b.startsWith("-"));
  const oids = run === octopus ? [] : bases.filter((b) => !options.includes(b)).map(get);
  return withIndex(repo, (ix, wt) => contained({ repo, ix, wt, bases: oids, head: head ?? { oid: now, name: "HEAD" }, others: rest, options: options.map((o) => o.replace(/^--?/, "")) }, run));
}
export const mergeResolve = (c: Invocation): number => byFile(c, resolve);
export const mergeOctopus = (c: Invocation): number => byFile(c, octopus);

export function mergeOneFile(c: Invocation): number {
  const line = `usage: git merge-one-file <orig blob> <our blob> <their blob> <path> <orig mode> <our mode> <their mode>\n\n`;
  if (c.args.length !== 7) return usage(c, `${line}${line}Blob ids and modes should be empty for missing files.\n`, 1);
  atTop(c);
  const { repo } = c;
  const [b, o, t, path, bm, om, tm] = c.args as [BStr, BStr, BStr, BStr, BStr, BStr, BStr];
  const state = (oid: BStr, mode: BStr): FileState | null => (oid === "" ? null : { oid, mode: parseInt(mode, 8) });
  if (!withIndex(repo, (ix, wt) => settleFile(repo, ix, wt, path, [state(b, bm), state(o, om), state(t, tm)]))) throw new ExitError(1);
  return 0;
}
