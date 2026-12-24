import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { autoMaintenance } from "../commit/maintenance.js";
import { parseBool, type Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { combineFilters, filterText, parseFilter, type FilterSpec } from "../revision/filter.js";
import { protectedConfig } from "../setup.js";
import { fetchSubmodules } from "../submodule/fetch-all.js";
import { parseRecurse, submodules, type RecurseMode } from "../submodule/modules.js";
import { FetchHead } from "../transport/fetch-head.js";
import { fetchMany, passedOn, type PassedOn } from "../transport/fetch-many.js";
import { fetchFormat } from "../transport/fetch-table.js";
import { fetchFrom, type FetchOptions } from "../transport/fetch.js";
import { noteCommits } from "../transport/fetched-graph.js";
import { makePartial } from "../transport/partial.js";
import type { TagMode } from "../transport/ref-map.js";
import { parseRefspecs, type Refspec } from "../transport/refspec.js";
import { remotesOf, type Remote } from "../transport/remote.js";
import { negotiationAlgorithm } from "../transport/negotiate.js";
import { negotiationTips } from "../transport/tips.js";
import { openTransport, using } from "../transport/transport.js";
import { anonymizeUrl } from "../transport/url.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const USAGE = [
  "git fetch [<options>] [<repository> [<refspec>...]]",
  "git fetch [<options>] <group>",
  "git fetch --multiple [<options>] [(<repository>|<group>)...]",
  "git fetch --all [<options>]",
];

/** All of the history there is. */
const INFINITE = 0x7fffffff;

export async function fetch(c: Invocation & { repo: Repository }): Promise<number> {
  const { ctx } = c;
  const config = c.maybeRepo?.config ?? protectedConfig(ctx);
  const o = {
    verbosity: 0, all: null as boolean | null, setUpstream: false, append: false, atomic: false, uploadPack: null as BStr | null, force: false, multiple: false, tags: null as "all" | "none" | null, jobs: null as number | null,
    prefetch: false, prune: null as boolean | null, pruneTags: null as boolean | null, recurse: configuredRecursion(config), recurseDefault: "on-demand" as RecurseMode, prefix: "", dryRun: false, porcelain: false, writeHead: true, keep: false,
    updateHeadOk: false, progress: null as boolean | null, depth: null as BStr | null, since: null as BStr | null, not: [] as BStr[], deepen: null as number | null, unshallow: false, refetch: false, updateShallow: false, refmap: null as Refspec[] | null,
    serverOptions: null as BStr[] | null, family: undefined as 4 | 6 | undefined, restrict: null as BStr[] | null, include: null as BStr[] | null, negotiateOnly: false, filter: null as FilterSpec | null, noFilter: false, maintenance: true,
    showForced: config.bool("fetch.showforcedupdates", true), graph: null as boolean | null, stdin: false,
  };
  let recurseAsked = false;
  const cli = new Options(ctx, USAGE)
    .verbosity(() => o.verbosity, (n) => (o.verbosity = n))
    .bool("all", "fetch from all remotes", (v) => (o.all = v))
    .bool("set-upstream", "set upstream for git pull/fetch", (v) => (o.setUpstream = v))
    .bool("a,append", "append to .git/FETCH_HEAD instead of overwriting", (v) => (o.append = v))
    .bool("atomic", "use atomic transaction to update references", (v) => (o.atomic = v))
    .str("upload-pack", "path", "path to upload pack on remote end", (v) => (o.uploadPack = v))
    .bool("f,force", "force overwrite of local reference", (v) => (o.force = v))
    .bool("m,multiple", "fetch from multiple remotes", (v) => (o.multiple = v))
    .bool("t,tags", "fetch all tags and associated objects", (v) => (o.tags = v ? "all" : "none"))
    .flag("n", "do not fetch all tags (--no-tags)", () => (o.tags = "none"))
    .int("j,jobs", "n", "number of submodules fetched in parallel", (n) => (o.jobs = n))
    .bool("prefetch", "modify the refspec to place all refs within refs/prefetch/", (v) => (o.prefetch = v))
    .bool("p,prune", "prune remote-tracking branches no longer on remote", (v) => (o.prune = v))
    .bool("P,prune-tags", "prune local tags no longer on remote and clobber changed tags", (v) => (o.pruneTags = v))
    .opt("recurse-submodules", "on-demand", "control recursive fetching of submodules", (v, off) => {
      o.recurse = off ? "no" : v === null ? "yes" : recursion(v, "recurse-submodules argument");
      recurseAsked = o.recurse !== "no";
    })
    .bool("dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("porcelain", "machine-readable output", (v) => (o.porcelain = v))
    .bool("write-fetch-head", "write fetched references to the FETCH_HEAD file", (v) => (o.writeHead = v))
    .bool("k,keep", "keep downloaded pack", (v) => (o.keep = v))
    .bool("u,update-head-ok", "allow updating of HEAD ref", (v) => (o.updateHeadOk = v))
    .bool("progress", "force progress reporting", (v) => (o.progress = v))
    .str("depth", "depth", "deepen history of shallow clone", (v) => (o.depth = v))
    .str("shallow-since", "time", "deepen history of shallow repository based on time", (v) => (o.since = v))
    .str("shallow-exclude", "ref", "deepen history of shallow clone, excluding ref", (v) => (o.not = v === null ? [] : [...o.not, v]))
    .int("deepen", "n", "deepen history of shallow clone", (n) => (o.deepen = n))
    .flag("unshallow", "convert to a complete repository", () => (o.unshallow = true))
    .flag("refetch", "re-fetch without negotiating common commits", () => (o.refetch = true))
    .str("submodule-prefix", "dir", "prepend this to submodule path output", (v) => (o.prefix = v ?? ""), { hidden: true })
    .call("recurse-submodules-default", "on-demand", "default for recursive fetching of submodules (lower priority than config files)", (v) => (o.recurseDefault = recursion(v, "recurse-submodules-default argument")), { hidden: true })
    .bool("update-shallow", "accept refs that update .git/shallow", (v) => (o.updateShallow = v))
    .call("refmap", "refmap", "specify fetch refmap", (v) => (o.refmap = [...(o.refmap ?? []), ...parseRefspecs(v === "" ? [] : [v], "fetch")]), { noNeg: true })
    .str("o,server-option", "server-specific", "option to transmit", (v) => (o.serverOptions = v === null ? [] : [...(o.serverOptions ?? []), v]))
    .flag("4,ipv4", "use IPv4 addresses only", () => (o.family = 4))
    .flag("6,ipv6", "use IPv6 addresses only", () => (o.family = 6))
    .str("negotiation-restrict", "revision", "report that we have only objects reachable from this object", (v) => (o.restrict = v === null ? [] : [...(o.restrict ?? []), v]))
    .str("negotiation-tip", "revision", "alias of --negotiation-restrict", (v) => (o.restrict = v === null ? [] : [...(o.restrict ?? []), v]), { aliasOf: "negotiation-restrict" })
    .str("negotiation-include", "revision", "ensure this ref is always sent as a negotiation have", (v) => (o.include = v === null ? [] : [...(o.include ?? []), v]))
    .bool("negotiate-only", "do not fetch a packfile; instead, print ancestors of negotiation tips", (v) => (o.negotiateOnly = v))
    .str("filter", "args", "object filtering", (v) => {
      o.noFilter = v === null;
      o.filter = v === null ? null : combineFilters(ctx, o.filter, parseFilter(v, { auto: true }));
    })
    .bool("auto-maintenance", "run 'maintenance --auto' after fetching", (v) => (o.maintenance = v))
    .bool("auto-gc", "run 'maintenance --auto' after fetching", (v) => (o.maintenance = v))
    .bool("show-forced-updates", "check for forced-updates on all updated branches", (v) => (o.showForced = v))
    .bool("write-commit-graph", "write the commit-graph after fetching", (v) => (o.graph = v))
    .bool("stdin", "accept refspecs from stdin", (v) => (o.stdin = v));
  const args = cli.parse(c.args);
  const { repo } = c;
  const { trace } = ctx;
  const format = fetchFormat(repo, o.porcelain);

  negotiationAlgorithm(config);
  if (o.negotiateOnly && recurseAsked && o.recurse !== "no") throw fatal("options '--negotiate-only' and '--recurse-submodules' cannot be used together", "INVALID_ARGUMENT");
  if (o.negotiateOnly && !o.restrict?.length) throw fatal("--negotiate-only needs one or more --negotiation-restrict=*", "INVALID_ARGUMENT");
  if (o.deepen !== null && o.deepen !== 0) {
    if (o.deepen < 0) throw fatal("negative depth in --deepen is not supported", "INVALID_ARGUMENT");
    if (o.depth !== null) throw fatal("options '--deepen' and '--depth' cannot be used together", "INVALID_ARGUMENT");
    o.depth = String(o.deepen);
  }
  let depth = 0;
  if (o.unshallow) {
    if (o.depth !== null) throw fatal("options '--depth' and '--unshallow' cannot be used together", "INVALID_ARGUMENT");
    if (!repo.shallow.size) throw fatal("--unshallow on a complete repository does not make sense", "INVALID_ARGUMENT");
    depth = INFINITE;
  } else if (o.depth !== null) {
    depth = /^[+]?\d+$/.test(o.depth) ? Number(o.depth) : 0;
    if (depth < 1) throw fatal(`depth ${o.depth} is not a positive number`, "INVALID_ARGUMENT");
  }
  if (o.porcelain) {
    if (recurseAsked) throw fatal("options '--porcelain' and '--recurse-submodules' cannot be used together", "INVALID_ARGUMENT");
    o.recurse = "no";
  }
  if (o.negotiateOnly) o.recurse = "no";

  const specs = args.slice(1);
  /** A name that follows itself counts once. */
  const once = (names: readonly BStr[]): BStr[] => names.filter((x, i) => x !== names[i - 1]);
  let remote: Remote | null = null;
  let many: BStr[] | null = null;
  const all = o.all ?? (!args.length && config.bool("fetch.all", false));
  if (all) {
    if (args.length === 1) throw fatal("fetch --all does not take a repository argument", "INVALID_ARGUMENT");
    if (args.length > 1) throw fatal("fetch --all does not make sense with refspecs", "INVALID_ARGUMENT");
    many = remotesOf(repo).all().filter((r) => !r.skipFetchAll).map((r) => r.name);
    if (many.length === 1) [remote, many] = [remotesOf(repo).get(many[0]!), null];
  } else if (!args.length) remote = remotesOf(repo).get(null);
  else if (args[0] === "" && !o.multiple) remote = null;
  else if (o.multiple) many = once(args.flatMap((a) => members(repo, a) ?? unknownRemote(a)));
  else {
    // A group of one only counts as a group with --multiple.
    const group = remotesOf(repo).group(args[0]!);
    if (group.length > 1) {
      if (specs.length) throw fatal("fetching a group and specifying refspecs does not make sense", "INVALID_ARGUMENT");
      many = once(group);
    } else remote = remotesOf(repo).get(args[0]!);
  }

  const tips = o.restrict ?? remote?.negotiationRestrict ?? [];
  const pack: FetchOptions["pack"] = {
    keep: o.keep,
    updateShallow: o.updateShallow,
    refetch: o.refetch,
    filter: o.filter ? filterText(o.filter) : undefined,
    tips: tips.length ? negotiationTips(repo, tips, "restrict") : null,
    include: negotiationTips(repo, o.include ?? remote?.negotiationInclude ?? [], "include"),
  };
  if (o.negotiateOnly) return negotiateOnly(repo, remote, pack, { family: o.family, uploadPack: o.uploadPack ?? undefined, serverOptions: o.serverOptions ?? undefined });

  const write = o.writeHead && !o.dryRun;
  const start = (): void => {
    if (write && !o.append) FetchHead.clear(repo);
  };
  const before = o.recurse === "no" ? [] : repo.refs.list().flatMap((r) => r.oid ?? []);
  const shared: PassedOn = {
    dryRun: o.dryRun, prune: o.prune, pruneTags: o.pruneTags, updateHeadOk: o.updateHeadOk, force: o.force, keep: o.keep, recurse: o.recurse, tags: o.tags, verbosity: o.verbosity, family: o.family, writeHead: o.writeHead, porcelain: o.porcelain,
  };
  const bundles = config.get("fetch.bundleuri");
  if (bundles) {
    const { BundleFetch } = await import("../bundle/fetch.js");
    if (!(await new BundleFetch(repo).fromUri(bundles))) ctx.warning(`failed to fetch bundles from '${bundles}'`);
  }
  let status = 0;
  let news: Oid[] = [];
  if (remote) {
    if (o.filter) trace.region("fetch", "setup-partial", () => makePartial(repo, remote.name, filterText(o.filter!)));
    const prune = o.prune ?? remote.prune ?? config.bool("fetch.prune", false);
    const pruneTags = o.pruneTags ?? remote.pruneTags ?? config.bool("fetch.prunetags", false);
    Object.assign(shared, { prune, pruneTags });
    const parsed = parseRefspecs([...named(specs), ...(o.stdin ? fromStdin(ctx) : [])], "fetch");
    start();
    const r = await trace.regionAsync("fetch", "fetch-one", () =>
      fetchFrom(repo, remote, parsed, {
        verbosity: o.verbosity,
        progress: o.progress ?? (ctx.stderr.isTTY && o.verbosity >= 0),
        format,
        action: ctx.env["GIT_REFLOG_ACTION"] || ["fetch", ...c.args.map(anonymizeUrl)].join(" "),
        tags: tagMode(o.tags, remote),
        prune,
        pruneTags,
        force: o.force,
        atomic: o.atomic,
        dryRun: o.dryRun,
        writeHead: write,
        showHead: o.writeHead || o.dryRun,
        updateHeadOk: o.updateHeadOk,
        refmap: o.refmap,
        prefetch: o.prefetch,
        setUpstream: o.setUpstream,
        showForced: o.showForced,
        uploadPack: o.uploadPack ?? undefined,
        serverOptions: o.serverOptions ?? undefined,
        family: o.family,
        pack,
        history: { depth, deepenRelative: o.deepen !== null && o.deepen > 0, since: o.since ?? undefined, not: o.not },
        noFilter: o.noFilter,
      }),
    );
    ({ status, news } = r);
  } else if (many) {
    if (o.filter) throw fatal("--filter can only be used with the remote configured in extensions.partialclone", "INVALID_ARGUMENT");
    if (o.atomic) throw fatal("--atomic can only be used when fetching from one remote", "INVALID_ARGUMENT");
    if (o.stdin) throw fatal("--stdin can only be used when fetching from one remote", "INVALID_ARGUMENT");
    start();
    status = await fetchMany(repo, many, { ...shared, serverOptions: o.serverOptions ?? [], jobs: jobCount(o.jobs) ?? config.int("fetch.parallel") ?? 1 });
  } else start(); // There is no remote to ask.

  if (!status && remote && o.recurse !== "no" && o.recurseDefault !== "no") {
    const ok = await trace.regionAsync("fetch", "recurse-submodule", () =>
      fetchSubmodules(repo, {
        news,
        before,
        args: passedOn(shared),
        mode: o.recurse,
        fallback: o.recurseDefault,
        prefix: o.prefix,
        quiet: o.verbosity < 0,
        jobs: jobCount(o.jobs) ?? config.int("submodule.fetchjobs") ?? submodules(repo).fetchJobs ?? 1,
      }),
    );
    if (!ok) status = 1;
  }
  if (!status && (o.graph ?? config.bool("fetch.writecommitgraph", false))) await noteCommits(repo, remote ? news : null);
  if (o.maintenance) {
    // Everything came once more, which leaves much to throw away.
    const off = (key: string): boolean => config.int(key) === 0;
    const settings = { "gc.autoPackLimit": off("gc.autopacklimit") ? "0" : "1", "maintenance.incremental-repack.auto": off("maintenance.incremental-repack.auto") ? "0" : "-1" };
    await autoMaintenance(repo, o.verbosity < 0, o.refetch ? { settings } : {});
  }
  return status;
}

const jobCount = (n: number | null): number | null => (n === null || n < 0 ? null : n);

function tagMode(asked: "all" | "none" | null, remote: Remote): TagMode {
  if (asked !== null) return asked;
  return remote.tagOpt === "tags" ? "all" : remote.tagOpt === "no-tags" ? "none" : "follow";
}

/** Remotes that a group stands for, or the one remote of that name. */
function members(repo: Repository, name: BStr): BStr[] | null {
  const group = remotesOf(repo).group(name);
  if (group.length) return group;
  return remotesOf(repo).known(name)?.configured ? [name] : null;
}

function unknownRemote(name: BStr): never {
  throw fatal(`no such remote or remote group: ${name}`, "NOT_FOUND");
}

/** Put "tag <name>" into the form of a refspec. */
function named(words: readonly BStr[]): BStr[] {
  const out: BStr[] = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== "tag") out.push(words[i]!);
    else {
      const tag = words[++i];
      if (tag === undefined) throw fatal("you need to specify a tag name", "INVALID_ARGUMENT");
      out.push(`refs/tags/${tag}:refs/tags/${tag}`);
    }
  }
  return out;
}

function fromStdin(ctx: Context): BStr[] {
  const out: BStr[] = [];
  for (let l = ctx.stdin.readLine(); l !== null; l = ctx.stdin.readLine()) out.push(l.replace(/\n$/, ""));
  return out;
}

/** Print which of our commits the server has too. */
async function negotiateOnly(repo: Repository, remote: Remote | null, pack: FetchOptions["pack"], o: { family?: 4 | 6 | undefined; uploadPack?: BStr | undefined; serverOptions?: BStr[] | undefined }): Promise<number> {
  if (!remote) throw fatal("must supply remote when using --negotiate-only", "INVALID_ARGUMENT");
  const { ctx, config } = repo;
  const t = openTransport({ ctx, config, repo }, remote, remote.urls[0]!, { who: "fetch", ...o });
  t.wish?.({ tips: pack.tips ?? null });
  const common = await using(t, () => t.negotiate(pack.tips ?? [], pack.include));
  if (common === null) return 255;
  for (const oid of common) ctx.out(`${oid}\n`);
  return 0;
}

function recursion(v: BStr, what: string): RecurseMode {
  const r = parseRecurse(v);
  if (r === null) throw fatal(`bad ${what}: ${v}`, "INVALID_ARGUMENT");
  return r;
}

function configuredRecursion(config: Config): RecurseMode | null {
  let how: RecurseMode | null = null;
  for (const e of config.entries) {
    if (e.key === "submodule.recurse") how = parseBool(e.value) ? "yes" : "no";
    else if (e.key === "fetch.recursesubmodules") how = e.value === null ? "yes" : recursion(e.value, "fetch.recursesubmodules argument");
  }
  return how;
}
