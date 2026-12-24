import { follow, shortBranch } from "../refs/tracking.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import { awaitHook, type HookOptions } from "../hooks.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { checkPush, type Lease } from "./push-check.js";
import { findSources, matchPush, type PushUpdate } from "./push-match.js";
import { pushAdvice, PushTable, reportFailedPush } from "./push-report.js";
import { excluded, trackingRef, type Refspec } from "./refspec.js";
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
    progress: verbosity >= 0 && !!o.progress,
    thin: o.thin ?? true,
  });
  const { ok, updates, unheard } = await ctx.trace.regionAsync("push", "transport_push", () => using(t, () => attempt(repo, t, remote, url, specs, o)));
  if (ok || unheard) return ok;
  reportFailedPush(repo, url, updates);
  pushAdvice(repo, updates);
  return false;
}

async function attempt(repo: Repository, t: Transport, remote: Remote, url: BStr, specs: readonly Refspec[], o: PushOptions): Promise<{ ok: boolean; updates: PushUpdate[]; unheard?: boolean }> {
  const { ctx } = repo;
  const { trace } = ctx;
  const verbosity = o.verbosity ?? 0;
  await t.prepare?.();
  const sources = findSources(repo, specs);
  if (!sources) return { ok: false, updates: [] };
  const listed = await trace.regionAsync("transport_push", "get_refs_list", () => t.listForPush());
  const theirs = listed.filter((r) => r.name !== "HEAD");
  const updates = matchPush(repo, theirs, specs, sources, { prune: !!o.prune, mirror: !!o.mirror, followTags: !!o.followTags, force: !!o.force });
  if (!updates) return { ok: false, updates: [] };
  checkPush(repo, updates, { leases: o.leases ?? [], ifIncludes: !!o.forceIfIncludes, tracking: remote.fetchSpecs, canDelete: t.canDelete });
  if (!o.noVerify && !(await prePush(repo, remote, url, updates))) return { ok: false, updates: [] };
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
      progress: !!o.progress,
      thin: o.thin ?? true,
      dryRun: !!o.dryRun,
      atomic: !!o.atomic,
      unwanted: (name) => excluded(specs, name),
      signed: o.signed ?? "no",
      pushOptions: o.pushOptions ?? [],
      force: !!o.force,
      forceIfIncludes: !!o.forceIfIncludes,
      ...(repo.config.bool("push.negotiate") ? { negotiate: (tips) => negotiateFirst(repo, remote, url, tips) } : {}),
    }),
  );
  const settled = (u: PushUpdate): boolean => u.status === "up-to-date" || u.status === "unheard";
  ok &&= !!sent && updates.every((u) => u.status === "ok" || settled(u));
  if (verbosity >= 0 || !ok) new PushTable(repo, url, { verbose: verbosity > 0, porcelain: !!o.porcelain, updates }).print();
  if (o.setUpstream) setUpstreams(repo, remote, updates, !!o.dryRun, verbosity < 0);
  const known = remotesOf(repo).trackedBy(remote, url);
  if (!o.dryRun) for (const u of updates) if (u.status === "ok" || u.status === "up-to-date") noteTracking(repo, known, u, verbosity > 0);
  if (o.porcelain) {
    if (sent !== false) ctx.out("Done\n");
  } else if (verbosity >= 0 && (sent === null || (ok && updates.every(settled)))) ctx.err("Everything up-to-date\n");
  return { ok, updates, unheard: sent === null };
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
async function prePush(repo: Repository, remote: Remote, url: BStr, updates: readonly PushUpdate[]): Promise<boolean> {
  if (!repo.hasHook("pre-push")) return true;
  const settled = new Set(["non-fast-forward", "stale", "updated-since", "up-to-date"]);
  const lines = updates.filter((u) => !settled.has(u.status)).map((u) => `${u.from ?? "(delete)"} ${u.new} ${u.name} ${u.old}\n`);
  // Unlike with other hooks, what it prints is ours.
  const { stdout } = repo.ctx;
  stdout.flush();
  const out: HookOptions = stdout.fd !== null ? { stdout: { fd: stdout.fd } } : { onOutput: (b) => stdout.write(b) };
  return !(await awaitHook(repo, "pre-push", [remote.name, url], { ...out, stdin: lines.join("") }));
}

/** Our idea of where the server's refs are moves along. */
export function noteTracking(repo: Repository, remote: Remote, u: PushUpdate, verbose: boolean): void {
  const { ctx, refs } = repo;
  for (const r of u.reports.length ? u.reports : [{}]) {
    const dst = trackingRef(remote.fetchSpecs, r.name ?? u.name);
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
