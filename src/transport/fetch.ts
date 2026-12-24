import type { Oid } from "../objects/hash.js";
import { follow, shortBranch } from "../refs/tracking.js";
import { branchesInUse } from "../worktree/linked.js";
import { RefRejected } from "../refs/backend.js";
import type { RefTransaction } from "../refs/transaction.js";
import type { Repository } from "../repository.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal, isStepError } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { checkConnected } from "./connected.js";
import { FetchHead } from "./fetch-head.js";
import { isDeepening, reportUnfound, type FetchPackOptions } from "./fetch-common.js";
import { sought, type Sought } from "./fetch-pack.js";
import { FetchTable, type FetchFormat } from "./fetch-table.js";
import { RefUpdates } from "./fetch-update.js";
import { remoteFilter } from "./partial.js";
import { pruneRefs } from "./prune-refs.js";
import { ALL_TAGS, mapRefs, refPrefixes, tagsToFollow, type FetchTarget, type TagMode } from "./ref-map.js";
import type { Refspec } from "./refspec.js";
import { followHead, headModeFor } from "./remote-head.js";
import type { RemoteRef } from "./remote-refs.js";
import type { Remote } from "./remote.js";
import { openTransport, using, type Transport } from "./transport.js";

export interface FetchOptions {
  verbosity: number;
  progress: boolean;
  format: FetchFormat;
  /** For reflogs, as "fetch origin". */
  action: BStr;
  tags: TagMode;
  prune: boolean;
  pruneTags: boolean;
  force: boolean;
  atomic: boolean;
  dryRun: boolean;
  /** Fill FETCH_HEAD. */
  writeHead: boolean;
  /** Mention what only goes there. */
  showHead: boolean;
  /** Even the checked-out branch may be changed. */
  updateHeadOk: boolean;
  refmap: readonly Refspec[] | null;
  prefetch: boolean;
  setUpstream: boolean;
  showForced: boolean;
  uploadPack?: BStr | undefined;
  serverOptions?: readonly BStr[] | undefined;
  family?: 4 | 6 | undefined;
  /** Passed on to the exchange of objects. */
  pack: Pick<FetchPackOptions, "keep" | "filter" | "refetch" | "updateShallow" | "tips" | "include">;
  /** How much history to get. */
  history: Pick<FetchPackOptions, "depth" | "deepenRelative" | "since" | "not">;
  /** Take no account of a filter that is set up for the remote. */
  noFilter?: boolean;
}

export interface FetchOutcome {
  status: number;
  /** New values of refs. */
  news: Oid[];
}

/** Fetch from one remote. Everything that goes wrong with single refs has been reported. */
export function fetchFrom(repo: Repository, remote: Remote, specs: readonly Refspec[], o: FetchOptions): Promise<FetchOutcome> {
  return new Fetch(repo, remote, specs, o).run();
}

class Fetch {
  private readonly url: BStr;
  private readonly table: FetchTable;
  private readonly head: FetchHead;
  private readonly transaction: RefTransaction;
  private readonly updates: RefUpdates;
  /** Files that keep new packs from being repacked until refs hold on to their objects. */
  private readonly locks: BStr[] = [];

  /** Refs that were not taken because the server's history ends sooner than ours. */
  private readonly tooShallow = new Set<FetchTarget>();

  constructor(
    private readonly repo: Repository,
    private readonly remote: Remote,
    private specs: readonly Refspec[],
    private readonly o: FetchOptions,
  ) {
    this.url = remote.urls[0]!;
    this.table = new FetchTable(repo, this.url, { ...o, writeHead: o.showHead });
    this.head = new FetchHead(repo, this.url, o.writeHead);
    this.transaction = repo.refs.transaction({ batch: !o.atomic });
    this.updates = new RefUpdates(repo, this.table, this.head, this.transaction, { remote: remote.name, action: o.action, force: o.force, dryRun: o.dryRun, showForced: o.showForced });
  }

  async run(): Promise<FetchOutcome> {
    const { repo, remote, o } = this;
    const { ctx, config } = repo;
    const t = openTransport({ ctx, config, repo }, remote, this.url, {
      who: "fetch",
      uploadPack: o.uploadPack ?? remote.uploadPack ?? undefined,
      family: o.family,
      verbose: Math.max(0, o.verbosity),
      quiet: o.verbosity < 0,
      progress: o.progress,
      serverOptions: o.serverOptions,
    });
    const { filter } = this;
    t.wish?.({ ...o.pack, ...o.history, filter, promisor: filter !== undefined });
    try {
      return { status: await using(t, () => this.exchange(t)), news: this.updates.news };
    } finally {
      for (const path of this.locks) removeFile(ctx.fs, path);
    }
  }

  private get filter(): BStr | undefined {
    const { o } = this;
    return o.pack.filter ?? (o.noFilter ? undefined : remoteFilter(this.repo, this.remote.name));
  }

  private async exchange(t: Transport): Promise<number> {
    const { repo, remote, o, table } = this;
    const { trace } = repo.ctx;
    const named = this.specs.length > 0;
    const mode = named ? null : headModeFor(repo, remote);
    if (o.pruneTags && !named && !remote.configured) this.specs = [ALL_TAGS];
    const askHead = mode !== null && mode.how !== "never";
    let theirs: RemoteRef[] = [];
    if (!this.specs.length || o.tags !== "none" || this.specs.some((s) => !s.exact) || o.prune) {
      const prefixes = refPrefixes(repo, remote, this.specs, { tags: o.tags, pruneTags: o.pruneTags, head: askHead });
      theirs = await trace.regionAsync("fetch", "remote_refs", () => t.listRefs({ prefixes }));
    }
    const map = mapRefs(repo, remote, theirs, this.specs, { tags: o.tags, refmap: o.refmap, prefetch: o.prefetch, pruneTags: o.pruneTags });
    if (map.followTags) await t.followTags?.();
    if (!o.updateHeadOk) this.refuseCurrent(map.targets);
    table.fit(map.targets);
    let ok = true;
    if (o.prune) {
      const from = this.specs.length ? this.specs : [...remote.fetchSpecs, ...(o.pruneTags ? [ALL_TAGS] : [])];
      ok = pruneRefs(repo, from, theirs, table, { dryRun: o.dryRun, transaction: o.atomic ? this.transaction : null, remote: remote.name });
      table.flush();
    }
    const stored = await this.bring(t, map.targets, { includeTag: map.followTags });
    if (stored && map.followTags) ok = (await this.backfill(t, theirs, map.targets)) && ok;
    ok &&= stored;
    if (o.atomic) {
      const status = this.settle(ok);
      if (status) return status;
    } else {
      ok = this.updates.commit() && ok;
      this.updates.show();
      this.head.write();
    }
    if (stored) {
      const clear = !o.setUpstream || this.upstream(map.targets);
      if (mode && clear) followHead(repo, remote, theirs, mode, { quiet: o.verbosity < 0, action: repo.ctx.env["GIT_REFLOG_ACTION"] || "fetch" });
    }
    table.flush();
    return ok ? 0 : 1;
  }

  /** Make all the changes at once, or none of them. Returns the exit status. */
  private settle(ok: boolean): number {
    const { table, transaction, repo } = this;
    this.updates.show();
    if (!ok) {
      table.flush();
      transaction.abort();
      return 1;
    }
    try {
      transaction.commit();
    } catch (e) {
      table.flush();
      if (!isStepError(e)) throw e;
      repo.ctx.error(e.message);
      return e instanceof RefRejected && e.reason === "refname conflict" ? 254 : 253;
    }
    this.head.write();
    return 0;
  }

  /** Get the objects for some refs and update those. */
  private async bring(t: Transport, targets: readonly FetchTarget[], how: { includeTag: boolean; after?: readonly FetchTarget[] }): Promise<boolean> {
    const { repo, o } = this;
    const { trace } = repo.ctx;
    const history = how.after ? {} : o.history;
    // There is no way to ask for a change of depth alone.
    if (!targets.length && isDeepening(o.history)) return false;
    if (!targets.length && o.pack.refetch) return this.store(targets);
    if (isDeepening(o.history) || o.pack.refetch || !(await this.here(targets))) {
      const stale = targets.filter((x) => x.dst === null || repo.refs.oid(x.dst) !== x.oid);
      const asked = stale.length ? stale : targets;
      const wanted = asked.map((x) => sought(x.name, x.oid, x.exact));
      const { filter } = this;
      const { connected, packs, failed } = await trace.regionAsync("fetch", "fetch_refs", () =>
        t.fetch(wanted, {
          who: "fetch",
          thin: true,
          quiet: o.verbosity < 0,
          verbose: o.verbosity > 1,
          progress: o.progress,
          ...o.pack,
          ...history,
          include: [...(o.pack.include ?? []), ...(how.after ?? []).map((x) => x.oid)],
          includeTag: how.includeTag,
          filter,
          promisor: filter !== undefined,
        }),
      );
      this.locks.push(...packs.flatMap((p) => (p.kept ? [`${p.base}.keep`] : [])));
      if (failed || !reportUnfound(repo.ctx, wanted.filter((x) => x.status !== "shallow"))) return false;
      this.noteShallow(targets, asked, wanted);
      const now = new Map(wanted.map((x) => [x.name, x.oid]));
      for (const x of targets) if (!x.exact) x.oid = now.get(x.name) ?? x.oid;
      return trace.regionAsync("fetch", "consume_refs", () => this.complete(targets, connected));
    }
    return this.store(targets);
  }

  /** Whether nothing has to be fetched. */
  private async here(targets: readonly FetchTarget[]): Promise<boolean> {
    const { repo } = this;
    if (!targets.every((t) => repo.odb.has(t.oid, true))) return false;
    return checkConnected(repo, targets.map((t) => t.oid), { hiddenFrom: "fetch", quiet: true });
  }

  /** Take note of what would move the ends of our history. */
  private noteShallow(targets: readonly FetchTarget[], asked: readonly FetchTarget[], wanted: readonly Sought[]): void {
    const seen = new Set<BStr>();
    for (const t of targets) {
      const i = asked.indexOf(t);
      if (i < 0 || wanted[i]!.status !== "shallow" || seen.has(t.name)) continue;
      seen.add(t.name);
      this.tooShallow.add(t);
    }
  }

  private async complete(all: readonly FetchTarget[], checked: boolean): Promise<boolean> {
    const { repo } = this;
    const targets = all.filter((t) => !this.tooShallow.has(t));
    if (!checked && !(await checkConnected(repo, targets.map((t) => t.oid), { hiddenFrom: "fetch" }))) {
      repo.ctx.error(`${this.url} did not send all necessary objects`);
      return false;
    }
    for (const t of all) if (this.tooShallow.has(t)) repo.ctx.warning(`rejected ${t.dst ?? t.name} because shallow roots are not allowed to be updated`);
    return this.store(targets);
  }

  private store(targets: readonly FetchTarget[]): boolean {
    const { repo, o } = this;
    const ok = this.updates.add(targets);
    if (!o.showForced && adviceOn(repo.ctx, repo.config, "fetchShowForcedUpdates")) {
      repo.ctx.warning("fetch normally indicates which branches had a forced update,\nbut that check has been disabled; to re-enable, use '--show-forced-updates'\nflag or run 'git config fetch.showForcedUpdates true'");
    }
    return ok;
  }

  /** Tags whose objects turn out to be here now. */
  private async backfill(t: Transport, theirs: readonly RemoteRef[], done: readonly FetchTarget[]): Promise<boolean> {
    const { o } = this;
    const more = tagsToFollow(this.repo, theirs, []).filter((x) => o.dryRun || !done.some((d) => d.dst === x.dst && !this.tooShallow.has(d)));
    return !more.length || this.bring(t, more, { includeTag: false, after: done });
  }

  /** A branch that is checked out must not change behind the user's back. */
  private refuseCurrent(targets: readonly FetchTarget[]): void {
    const { repo } = this;
    const branches = targets.filter((t) => t.dst?.startsWith("refs/heads/"));
    if (!branches.length) return;
    const used = branchesInUse(repo);
    for (const t of branches) {
      const w = used.get(t.dst!);
      if (w && !w.bare) throw fatal(`refusing to fetch into branch '${t.dst!}' checked out at '${w.path}'`, "INVALID_ARGUMENT");
    }
  }

  /** Follow the one ref that was fetched only for merging. False when there are several. */
  private upstream(targets: readonly FetchTarget[]): boolean {
    const { repo, remote } = this;
    const { ctx } = repo;
    const list = targets.filter((t) => t.dst === null);
    const [t] = list;
    if (!t) {
      ctx.warning("no source branch found;\nyou need to specify exactly one branch with the --set-upstream option");
      return true;
    }
    if (list.length > 1) {
      ctx.warning("multiple branches detected, incompatible with --set-upstream");
      return false;
    }
    const branch = repo.headRef();
    if (!branch?.startsWith("refs/heads/")) {
      ctx.warning(`could not set upstream of HEAD to '${shortBranch(t.name)}' from '${remote.name}' when it does not point to any branch.`);
      return true;
    }
    if (t.name === "HEAD" || t.name.startsWith("refs/heads/")) follow(repo, shortBranch(branch), remote.name, [t.name], true);
    else if (t.name.startsWith("refs/remotes/")) ctx.warning("not setting upstream for a remote remote-tracking branch");
    else if (t.name.startsWith("refs/tags/")) ctx.warning("not setting upstream for a remote tag");
    else ctx.warning("unknown branch type");
    return true;
  }
}
