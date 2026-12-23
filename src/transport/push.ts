import { follow, shortBranch } from "../refs/tracking.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import { runHook } from "../hooks.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { checkPush, type Lease } from "./push-check.js";
import { findSources, matchPush, type PushUpdate } from "./push-match.js";
import { pushAdvice, PushTable, reportFailedPush } from "./push-report.js";
import { applyRefspecs, type Refspec } from "./refspec.js";
import { remotesOf, type Remote } from "./remote.js";
import type { SignPolicy } from "./send-pack.js";
import { asChild } from "./take-pack.js";
import { negotiationTips } from "./tips.js";
import { openTransport, using, type Transport } from "./transport.js";

export interface PushOptions {
  who?: string;
  verbosity?: number;
  progress?: boolean;
  porcelain?: boolean;
  dryRun?: boolean;
  force?: boolean;
  leases?: readonly Lease[];
  forceIfIncludes?: boolean;
  prune?: boolean;
  /** Delete whatever is not here. */
  mirror?: boolean;
  followTags?: boolean;
  setUpstream?: boolean;
  atomic?: boolean;
  thin?: boolean;
  signed?: SignPolicy;
  pushOptions?: readonly BStr[];
  /** Skip the pre-push hook. */
  noVerify?: boolean;
  receivePack?: BStr | undefined;
  family?: 4 | 6 | undefined;
  /** Look after submodules once it is clear what is pushed. */
  submodules?: (updates: readonly PushUpdate[]) => Promise<void>;
  /** Submodules are all there is to push. */
  submodulesOnly?: boolean;
}

/** Bring the refs that `specs` name to the repository at `url`. False when not everything went as wanted, which has been reported. */
export async function push(repo: Repository, remote: Remote, url: BStr, specs: readonly Refspec[], o: PushOptions = {}): Promise<boolean> {
  const { ctx, config } = repo;
  const verbosity = o.verbosity ?? 0;
  if (verbosity > 0) ctx.err(`Pushing to ${url}\n`);
  const t = openTransport({ ctx, config, repo }, remote, url, {
    who: o.who ?? "push",
    receivePack: o.receivePack ?? remote.receivePack ?? undefined,
    family: o.family,
    verbose: Math.max(0, verbosity),
    quiet: verbosity < 0,
  });
  let updates: PushUpdate[] = [];
  const ok = await ctx.trace.regionAsync("push", "transport_push", () => using(t, async () => {
    const r = await attempt(repo, t, remote, url, specs, o);
    updates = r.updates;
    return r.ok;
  }));
  if (ok) return true;
  reportFailedPush(repo, url);
  pushAdvice(repo, updates);
  return false;
}

async function attempt(repo: Repository, t: Transport, remote: Remote, url: BStr, specs: readonly Refspec[], o: PushOptions): Promise<{ ok: boolean; updates: PushUpdate[] }> {
  const { ctx } = repo;
  const { trace } = ctx;
  const verbosity = o.verbosity ?? 0;
  const sources = findSources(repo, specs);
  if (!sources) return { ok: false, updates: [] };
  const theirs = await trace.regionAsync("transport_push", "get_refs_list", () => t.listForPush());
  const updates = matchPush(repo, theirs, specs, sources, { prune: !!o.prune, mirror: !!o.mirror, followTags: !!o.followTags, force: !!o.force });
  if (!updates) return { ok: false, updates: [] };
  checkPush(repo, updates, { leases: o.leases ?? [], ifIncludes: !!o.forceIfIncludes, tracking: remote.fetchSpecs, canDelete: t.canDelete });
  if (!o.noVerify && !prePush(repo, remote, url, updates)) return { ok: false, updates: [] };
  if (o.submodules) await trace.regionAsync("transport_push", "push_submodules", () => o.submodules!(updates));
  if (o.submodulesOnly) {
    if (o.porcelain) ctx.out("Done\n");
    else if (verbosity >= 0) ctx.err("Everything up-to-date\n");
    return { ok: true, updates };
  }
  let ok = updates.every((u) => u.status === "none" || u.status === "up-to-date");
  const sent = await trace.regionAsync("transport_push", "push_refs", () =>
    t.push(updates, {
      who: o.who ?? "push",
      url,
      quiet: verbosity < 0,
      progress: verbosity >= 0 && !!o.progress,
      thin: o.thin ?? true,
      dryRun: !!o.dryRun,
      atomic: !!o.atomic,
      signed: o.signed ?? "no",
      pushOptions: o.pushOptions ?? [],
      ...(repo.config.bool("push.negotiate") ? { negotiate: (tips) => negotiateFirst(repo, remote, url, tips) } : {}),
    }),
  );
  ok &&= sent && updates.every((u) => u.status === "ok" || u.status === "up-to-date");
  if (verbosity >= 0 || !ok) new PushTable(repo, url, { verbose: verbosity > 0, porcelain: !!o.porcelain, updates }).print();
  if (o.setUpstream) setUpstreams(repo, remote, updates, !!o.dryRun, verbosity < 0);
  const known = knownAs(repo, remote, url);
  if (!o.dryRun && known) for (const u of updates) if (u.status === "ok" || u.status === "up-to-date") noteTracking(repo, known, u, verbosity > 0);
  if (o.porcelain) ctx.out("Done\n");
  else if (verbosity >= 0 && ok && updates.every((u) => u.status === "up-to-date")) ctx.err("Everything up-to-date\n");
  return { ok, updates };
}

/** Ask the server's fetching side what it has, so that less needs to be sent. */
async function negotiateFirst(repo: Repository, remote: Remote, url: BStr, pushed: readonly Oid[]): Promise<Oid[]> {
  const { ctx, config } = repo;
  const [restrict, include] = [remote.negotiationRestrict, remote.negotiationInclude];
  const from = restrict.length ? restrict : pushed;
  const argv = ["git", "fetch", "--negotiate-only", ...from.map((x) => `--negotiation-restrict=${x}`), ...include.map((x) => `--negotiation-include=${x}`), url];
  const common = await asChild(ctx, argv, async () => {
    const t = openTransport({ ctx, config, repo }, remote, url, { who: "fetch" });
    return using(t, () => t.negotiate(negotiationTips(repo, from, "restrict"), negotiationTips(repo, include, "include")));
  });
  if (!common) ctx.warning("push negotiation failed; proceeding anyway with push");
  return common ?? [];
}

/** Tell the pre-push hook what is about to happen; false when it objects. */
function prePush(repo: Repository, remote: Remote, url: BStr, updates: readonly PushUpdate[]): boolean {
  if (!repo.hasHook("pre-push")) return true;
  const settled = new Set(["non-fast-forward", "stale", "updated-since", "up-to-date"]);
  const lines = updates.filter((u) => !settled.has(u.status)).map((u) => `${u.from ?? "(delete)"} ${u.new} ${u.name} ${u.old}\n`);
  return !runHook(repo, "pre-push", [remote.name, url], { stdin: lines.join("") });
}

/** The remote whose tracking refs a push concerns. A bare address will do when it belongs to just one. */
function knownAs(repo: Repository, remote: Remote, url: BStr): Remote | null {
  if (remote.configured) return remote;
  const same = remotesOf(repo).all().filter((r) => r.configured && (r.urls.includes(url) || r.pushUrls.includes(url)));
  return same.length === 1 ? same[0]! : null;
}

/** Our idea of where the server's refs are moves along. */
export function noteTracking(repo: Repository, remote: Remote, u: PushUpdate, verbose: boolean): void {
  const { ctx, refs } = repo;
  for (const r of u.reports.length ? u.reports : [{}]) {
    const dst = applyRefspecs(remote.fetchSpecs, r.name ?? u.name)?.dst;
    if (!dst) continue;
    if (verbose) ctx.err(`updating local tracking ref '${dst}'\n`);
    const now = r.new ?? u.new;
    if (!isNullOid(now)) refs.update(dst, now, undefined, { message: "update by push" });
    else if (refs.exists(dst)) refs.delete(dst);
  }
}

function setUpstreams(repo: Repository, remote: Remote, updates: readonly PushUpdate[], dryRun: boolean, quiet: boolean): void {
  for (const u of updates) {
    if (u.status !== "ok" && u.status !== "up-to-date") continue;
    if (u.from === null || isNullOid(u.new) || !u.name.startsWith("refs/heads/")) continue;
    const local = repo.refs.resolve(u.from)?.name;
    if (!local?.startsWith("refs/heads/")) continue;
    if (!dryRun) follow(repo, shortBranch(local), remote.name, [u.name], quiet);
    else if (!quiet) repo.ctx.out(`Would set upstream of '${shortBranch(local)}' to '${shortBranch(u.name)}' of '${remote.name}'\n`);
  }
}
