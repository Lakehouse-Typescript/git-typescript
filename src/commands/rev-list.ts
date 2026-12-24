import type { Invocation } from "../cli/command.js";
import { isUsageRequest, USAGE } from "../cli/options.js";
import { openBitmaps } from "../bitmap/open.js";
import { testBitmap } from "../bitmap/test.js";
import { BitmapWalk } from "../bitmap/walk.js";
import { DiffOptions } from "../diff/options.js";
import type { ObjectType, Oid, RawObject } from "../objects/hash.js";
import { promisedObjects } from "../objects/promised.js";
import type { Pack } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import { Bisection, bisectSteps, type Midpoint } from "../revision/bisect.js";
import { Decorations } from "../revision/decorations.js";
import { IncrementalCheck } from "../revision/connectivity.js";
import { reduceHeads } from "../revision/graph.js";
import { LaneGraph, type Upcoming } from "../revision/graph-draw.js";
import { graphStyle, GraphText } from "../revision/graph-text.js";
import { withUpcoming } from "../revision/log-print.js";
import { ObjectWalk, unwrapTags } from "../revision/objects.js";
import { PrettyPrinter } from "../revision/pretty.js";
import { RevisionQuery, sideMark, type WalkedCommit } from "../revision/rev-list.js";
import type { Entry, HistoryWalk } from "../revision/walk.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { humanBytes } from "../util/human.js";
import { Progress } from "../util/progress.js";
import { cEscape, quotePath } from "../util/quote.js";
import { completeDiffOptions } from "./diff-usage.js";

const HELP = `usage: git rev-list [<options>] <commit>... [--] [<path>...]

  limiting output:
    --max-count=<n>
    --max-age=<epoch>
    --min-age=<epoch>
    --sparse
    --no-merges
    --min-parents=<n>
    --no-min-parents
    --max-parents=<n>
    --no-max-parents
    --remove-empty
    --all
    --branches
    --tags
    --remotes
    --stdin
    --exclude-hidden=[fetch|receive|uploadpack]
    --quiet
  ordering output:
    --topo-order
    --date-order
    --reverse
  formatting output:
    --parents
    --children
    --objects | --objects-edge
    --disk-usage[=human]
    --unpacked
    --header | --pretty
    --[no-]object-names
    --abbrev=<n> | --no-abbrev
    --abbrev-commit
    --left-right
    --count
    -z
  special purpose:
    --bisect
    --bisect-vars
    --bisect-all
`;

type Missing = "error" | "allow-any" | "allow-promisor" | "print" | "print-info";
const MISSING: readonly string[] = ["error", "allow-any", "allow-promisor", "print", "print-info"];

export function revList(c: Invocation): number {
  if (isUsageRequest(c.args)) {
    c.ctx.out(HELP);
    return 0;
  }
  completeDiffOptions(c);
  return new RevList(c).run();
}

class RevList {
  private readonly repo: Repository;
  private readonly query: RevisionQuery;
  private readonly diff: DiffOptions;
  private readonly out: (s: BStr) => void;

  private counting = false;
  private quiet = false;
  private header = false;
  private timestamp = false;
  private commitHeader = true;
  private objectNames = true;
  private diskUsage: "no" | "bytes" | "human" = "no";
  private nul = false;
  private bisect = false;
  private bisectVars = false;
  private bisectAll = false;
  private bitmaps = false;
  private testing = false;
  private filterProvided = false;
  private printOmitted = false;
  private progressTitle: BStr | null = null;
  private missing: Missing | null = null;
  private missingOnly = false;
  /** With this many commits at most, they are compared with their parents instead of looking at all that the border has. */
  private cutoff = -1;

  private progress: Progress | null = null;
  private seen = 0;
  private readonly totals = { left: 0, right: 0, same: 0 };
  private size = 0;
  private readonly lost = new Map<Oid, { type: ObjectType | null; path: BStr }>();
  private promised: ReadonlySet<Oid> | null = null;
  private objects: ObjectWalk | null = null;
  private graph: LaneGraph | null = null;
  private text!: GraphText;
  private pretty: PrettyPrinter | null = null;
  private machine!: HistoryWalk;
  /** Commits given on the command line, which filters leave alone. */
  private readonly named = new Set<Oid>();
  private broken: GitError | null = null;
  private promisorPacks: Pack[] | null = null;
  private readonly repeated = new Set<Oid>();
  private readonly names: Decorations;
  private candidates = 0;
  private midpoint: Midpoint | null = null;
  private readonly distances = new Map<Oid, number>();

  constructor(private readonly c: Invocation) {
    const repo = (this.repo = c.repo);
    this.out = (s) => c.ctx.out(s);
    this.lookAhead(c.args);
    let strange = false;
    this.diff = new DiffOptions(repo);
    this.diff.loadBasicConfig(repo.config);
    this.query = new RevisionQuery(repo, {
      objects: true,
      diff: this.diff,
      own: (a) => this.option(a),
      unknown: () => {
        strange = true;
        return 1;
      },
      ...(this.missing !== null && this.missing !== "error" ? { lost: (oid) => this.lose(oid, null, "") } : {}),
    });
    this.names = new Decorations(repo, { include: [], exclude: [], softExclude: [] }, false);
    this.query.parse(c.args);
    if (strange) throw this.usage();
    this.check();
  }

  private usage(): ExitError {
    this.c.ctx.err(HELP);
    return new ExitError(USAGE);
  }

  /** How to treat missing objects has to be known before the first name is looked up. */
  private lookAhead(args: readonly BStr[]): void {
    for (const a of args) {
      if (a === "--") break;
      if (a.startsWith("--missing=") && MISSING.includes(a.slice(10))) this.missing = a.slice(10) as Missing;
      if (a.startsWith("--connectivity-check=")) this.repo.seeStored();
      if (a === "--exclude-promisor-objects" || (this.missing !== null && this.missing !== "error")) this.repo.promisorFetch = () => false;
    }
  }

  private option(a: BStr): boolean {
    switch (a) {
      case "--header": this.header = true; return true;
      case "--timestamp": this.timestamp = true; return true;
      case "--count": this.counting = true; return true;
      case "--quiet": this.quiet = true; return true;
      case "--bisect": this.bisect = true; return false;
      case "--bisect-all": this.bisect = this.bisectAll = true; return true;
      case "--bisect-vars": this.bisect = this.bisectVars = true; return true;
      case "--use-bitmap-index": this.bitmaps = true; return true;
      case "--test-bitmap": this.testing = true; return true;
      case "--object-names": this.objectNames = true; return true;
      case "--no-object-names": this.objectNames = false; return true;
      case "--commit-header": this.commitHeader = true; return true;
      case "--no-commit-header": this.commitHeader = false; return true;
      case "--filter-provided-objects": this.filterProvided = true; return true;
      case "--filter-print-omitted": this.printOmitted = true; return true;
      case "--missing-only": this.missingOnly = true; return true;
      case "--disk-usage": this.diskUsage = "bytes"; return true;
      case "-z": this.nul = true; return true;
    }
    const eq = a.indexOf("=");
    const v = a.slice(eq + 1);
    switch (a.slice(0, eq + 1)) {
      case "--disk-usage=":
        if (v !== "human") throw fatal(`invalid value for '--disk-usage=<format>': '${v}', the only allowed format is 'human'`, "INVALID_ARGUMENT");
        this.diskUsage = "human";
        return true;
      case "--progress=": this.progressTitle = v; return true;
      case "--missing=": return true;
      case "--connectivity-check=": this.setConnectivity(v); return true;
    }
    return false;
  }

  private setConnectivity(v: BStr): void {
    const m = /^(?:(full)|(incremental)|auto(?:=(\d+))?)$/.exec(v);
    if (!m) throw fatal(`unknown --connectivity-check mode '${v}'`, "INVALID_ARGUMENT");
    this.cutoff = m[1] ? -1 : m[2] ? Infinity : Number(m[3] ?? 1000);
  }

  private check(): void {
    const { query: q } = this;
    const { log, settings: s } = q;
    if (q.excludePromisor && this.missing !== null) throw fatal("options '--exclude_promisor_objects' and '--missing' cannot be used together", "INVALID_ARGUMENT");
    if (this.missingOnly && this.missing !== "print" && this.missing !== "print-info") throw fatal("--missing-only requires --missing=print or --missing=print-info", "INVALID_ARGUMENT");
    for (const [on, name] of [[this.counting, "--count"], [this.diskUsage !== "no", "--disk-usage"]] as const) if (this.missingOnly && on) throw together("--missing-only", name);
    if (!q.given && !q.stdinGiven && !q.objects && !this.testing) throw this.usage();
    // Options for changes are understood, but there is nothing to show them with.
    const merges = log.mergePatch === "all";
    const { diff } = this;
    if (log.recursive || log.fullDiff || merges || diff.picks || diff.filter !== null || [...diff.formats].some((f) => f !== "no-output")) throw this.usage();
    if (log.verbose) this.header = true;
    if (log.notes.show ?? log.notesByDefault) throw fatal("rev-list does not support display of notes", "INVALID_ARGUMENT");
    if (this.nul && (this.header || log.format || log.graph || this.timestamp || this.bisect || this.diskUsage !== "no" || this.bitmaps || q.edgeHint || q.leftRight || q.cherryMark)) {
      throw fatal("-z option used with unsupported option", "INVALID_ARGUMENT");
    }
    if (this.counting && q.objects && (q.leftRight || q.cherryMark)) throw fatal("marked counting and '--objects' cannot be used together", "INVALID_ARGUMENT");
    if (this.bisect || this.cutoff >= 0) s.limited = true;
  }

  // ---- running

  run(): number {
    const { ctx } = this.c;
    if (this.testing) {
      testBitmap(this.repo, this.query.items.map((x) => x.oid));
      return 0;
    }
    if (this.progressTitle !== null) this.progress = Progress.delayed(ctx, this.progressTitle, 0);
    const summary = this.counting || this.diskUsage !== "no";
    // Sums have a way of their own, and what cannot give them is tried again for the list.
    if (!this.bitmaps || !(this.fromBitmaps() || (summary && this.fromBitmaps()))) this.walk();
    this.progress?.stop();
    return this.summary();
  }

  private walk(): void {
    const { query: q } = this;
    const { log } = q;
    if (q.verifyObjects) this.verifyTips();
    if (q.objects) this.objects = this.objectWalk();
    const color = this.diff.useColor(this.repo.ctx.stdout);
    if (log.graph) this.graph = new LaneGraph(graphStyle(this.repo, { color, limit: log.graphLaneLimit, indent: log.graphIndent }));
    this.text = new GraphText(this.graph, "", this.out);
    this.pretty = new PrettyPrinter(this.repo, log.format ?? { kind: "raw" }, {
      ...(log.date ? { date: log.date } : {}),
      abbrev: log.abbrev,
      encoding: log.encoding,
      expandTabs: 0,
      color,
      email: { subjectPrefix: "", encodeHeaders: log.encodeEmailHeaders ?? false },
      decorations: this.names,
    });
    if (this.simple()) this.reduce();
    q.extraHooks = { ...(this.selective() ? { absent: (oid) => this.absent(oid) } : {}), collected: (list) => this.collected(list) };
    this.machine = q.machine();
    const steps = q.walk(this.machine);
    if (this.graph) for (const [w, next] of withUpcoming(steps)) this.commit(w, next);
    else for (const w of steps) this.commit(w, null);
    if (this.broken) throw this.broken;
    if (this.objects) this.showObjects();
  }

  /** With --maximal-only: whether the answer can be had without a walk, and without missing anything. */
  private simple(): boolean {
    const { query: q } = this;
    const { settings: s } = q;
    return s.maximalOnly && !s.limited && !q.objects && !q.log.format && !this.header && !this.counting && q.plain;
  }
  private reduce(): void {
    const { query: q } = this;
    const tips = new Set(reduceHeads(this.repo, q.starts().map((s) => s.oid)));
    q.items.splice(0, q.items.length, ...[...tips].map((oid) => ({ oid, name: oid, exclude: false })));
    q.noWalk = "sorted";
  }

  /** The commits of a range, before they are listed. */
  private collected(list: Entry[]): Entry[] {
    const { objects, query: q } = this;
    if (objects && list.length <= this.cutoff && q.items.some((x) => x.exclude)) {
      const check = new IncrementalCheck(this.repo, (oid) => q.excludePromisor && this.lose(oid, null, ""));
      if (!check.run(list.map((e) => e.node))) throw fatal("connectivity check failed", "OBJECT_NOT_FOUND");
      return [];
    }
    if (objects) {
      for (const { tree } of this.machine.strays()) objects.hideTree(tree);
      for (const { oid, tree } of q.edges(this.machine, list)) {
        objects.hideTree(tree);
        if (!q.edgeHint) continue;
        this.out(`-${oid}\n`);
        this.machine.mentioned(oid);
      }
    }
    if (!this.bisect) return list;
    const b = Bisection.among(list);
    this.candidates = b.all;
    const best = this.bisectAll ? b.ranked() : [b.best()].filter((x) => x !== null);
    this.midpoint = best[0] ?? null;
    if (this.bisectVars && !this.bisectAll) return [];
    if (this.bisectAll) for (const m of best) this.distances.set(m.oid, m.distance);
    const entries = new Map(list.map((e) => [e.node.oid, e]));
    return best.map((m) => entries.get(m.oid)!);
  }

  // ---- commits

  private commit(w: WalkedCommit, next: Upcoming | null): void {
    const { objects, query: q } = this;
    const listed = !objects || objects.commit(w, this.named.has(w.oid)) || w.boundary;
    if (listed && !this.missingOnly) this.showCommit(w, next);
    if (this.broken) throw this.broken;
    if (objects && q.inCommitOrder) this.showObjects();
  }

  private showCommit(w: WalkedCommit, next: Upcoming | null): void {
    if (this.query.walkReflogs) {
      // Only the first of several entries for a commit has the parents.
      if (this.repeated.has(w.oid)) w = { ...w, shown: [] };
      this.repeated.add(w.oid);
    }
    const { query: q, text } = this;
    const { log } = q;
    this.count();
    if (this.diskUsage !== "no") this.size += this.repo.odb.info(w.oid).diskSize;
    if (this.quiet || this.diskUsage !== "no") return;
    this.graph?.next(w.oid, w.links!, w.mark === "" ? "*" : w.boundary ? "o" : w.mark, next);
    text.begin();
    if (this.counting) {
      if (w.twin) this.totals.same++;
      else if (w.left) this.totals.left++;
      else this.totals.right++;
      return;
    }
    const verbose = this.header || log.format !== null;
    const kind = log.format?.kind ?? "raw";
    const user = verbose && (kind === "user" || kind === "reference");
    let t = this.timestamp ? `${w.date} ` : "";
    if (user && !this.commitHeader) {
      text.newLine();
      text.write(t);
    } else {
      if (log.format && kind !== "oneline") t += "commit ";
      if (!this.graph && !(this.nul && w.boundary)) t += w.mark;
      t += log.abbrevCommit ? this.pretty!.short(w.oid) : w.oid;
      if (q.parents) for (const p of w.shown) t += " " + p;
      if (q.children) for (const p of w.children ?? []) t += " " + p;
      if (this.bisectAll) t += this.distance(w.oid);
      if (this.nul) t += w.boundary ? "\0boundary=yes\0" : "\0";
      else t += log.format && kind === "oneline" ? " " : "\n";
      text.write(t);
    }
    if (verbose) this.message(w);
    else text.rest();
  }

  private message(w: WalkedCommit): void {
    const { text, query: q } = this;
    const { format } = q.log;
    const body = this.pretty!.print(w.oid, { parents: w.shown, mark: sideMark(w), ...(this.graph ? { column: this.graph.columns } : {}) });
    text.write(body);
    text.rest();
    if (!format) text.write("\0");
    else if (body !== "" || format.kind !== "user") text.write("\n");
  }

  private distance(oid: Oid): BStr {
    const names = this.names.format(oid, false).replace(/^ \(|\)$/g, "");
    return ` (${names === "" ? "" : names + ", "}dist=${this.distances.get(oid)!})`;
  }

  // ---- objects

  /** Read what was named to the full, and nothing from the commit-graph after that. */
  private verifyTips(): void {
    const { repo, query: q } = this;
    repo.withoutCommitGraph();
    for (const it of q.items) {
      const end = unwrapTags(repo, it.oid);
      for (const o of [...end.tags, end]) if (!this.intact(o.oid)) throw fatal(`bad object ${it.name}`, "OBJECT_CORRUPT");
    }
  }

  /** Whether the contents of an object belong to its name. */
  private intact(oid: Oid): boolean {
    const { odb } = this.repo;
    const at = odb.tryInfo(oid, false);
    let raw: RawObject | null = null;
    try {
      raw = odb.tryRead(oid, false, true);
    } catch (e) {
      // Damage in loose blobs is no reason to stop.
      if (!(e instanceof GitError) || at?.type !== "blob" || at.where !== "loose") throw e;
    }
    if (raw && odb.hash(raw.type, raw.data) === oid) return true;
    this.repo.ctx.error(`hash mismatch ${oid}`);
    return false;
  }

  private objectWalk(): ObjectWalk {
    const { repo, query: q } = this;
    const { paths } = q;
    const walk = new ObjectWalk(repo, {
      filter: q.objectFilter,
      filterProvided: this.filterProvided,
      collectOmitted: this.printOmitted,
      checkBlobs: true,
      fetch: !this.selective(),
      missing: (oid, type, path) => this.lose(oid, type, path),
      ...(q.excludePromisor ? { want: (oid: Oid) => !this.fromPromisor(oid) } : {}),
      ...(paths.empty ? {} : { select: (path: BStr, tree: boolean) => (tree ? paths.matchesTree(path) || paths.passes(path) : paths.matches(path)) }),
    });
    for (const it of q.items) {
      const end = unwrapTags(repo, it.oid);
      if (it.exclude) {
        for (const t of end.tags) walk.hideOne(t.oid);
        if (end.type !== null && end.type !== "commit") walk.hide(end.oid);
        continue;
      }
      end.tags.forEach((t) => walk.add({ oid: t.oid, name: t.tag }, "tag"));
      if (end.type === "commit") this.named.add(end.oid);
      else walk.add({ oid: end.oid, name: end.tags.length ? "" : (it.path ?? "") }, end.type);
    }
    return walk;
  }

  private showObjects(): void {
    const { odb } = this.repo;
    const { skipPacks } = this.query;
    const print = !this.quiet && !this.missingOnly && !this.counting && this.diskUsage === "no";
    const { nul, objectNames } = this;
    for (const o of this.objects!.objects()) {
      if (skipPacks && odb.packs().some((p) => skipPacks(p) && p.index.find(o.oid) >= 0)) continue;
      this.count();
      this.totals.right++;
      if (this.query.verifyObjects && o.type === "blob") this.intact(o.oid);
      if (this.diskUsage !== "no") this.size += odb.info(o.oid).diskSize;
      if (!print) continue;
      if (nul) this.out(objectNames && o.path !== "" ? `${o.oid}\0path=${o.path}\0` : o.oid + "\0");
      else this.out(objectNames ? `${o.oid} ${firstLine(o.path)}\n` : o.oid + "\n");
    }
  }

  private count(): void {
    this.progress?.update(++this.seen);
  }

  // ---- missing objects

  private selective(): boolean {
    return this.query.excludePromisor || (this.missing !== null && this.missing !== "error");
  }
  private absent(oid: Oid): boolean {
    if (this.query.excludePromisor && this.fromPromisor(oid)) return true;
    if (this.repo.knownNode(oid) || this.repo.commitGraph?.get(oid) || this.repo.odb.has(oid)) return false;
    try {
      return this.lose(oid, "commit", "");
    } catch (e) {
      // The child is still to be listed.
      if (!(e instanceof GitError)) throw e;
      this.broken = e;
      return true;
    }
  }
  /** Whether to go on without an object. */
  private lose(oid: Oid, type: ObjectType | null, path: BStr): boolean {
    if (this.query?.excludePromisor || this.missing === "allow-promisor") {
      const promised = (this.promised ??= promisedObjects(this.repo)).has(oid);
      if (!promised && this.missing && type) throw fatal(`unexpected missing ${type} object '${oid}'`, "OBJECT_NOT_FOUND");
      return promised;
    }
    if (this.missing === null || this.missing === "error") return false;
    if (!this.lost.has(oid)) this.lost.set(oid, { type, path });
    return true;
  }
  private fromPromisor(oid: Oid): boolean {
    this.promisorPacks ??= this.repo.odb.packs().filter((p) => p.has("promisor"));
    return this.promisorPacks.some((p) => p.index.find(oid) >= 0);
  }

  // ---- the end

  private summary(): number {
    const { totals: t, query: q } = this;
    const end = this.nul ? "\0" : "\n";
    if (this.printOmitted) for (const oid of this.objects?.omitted ?? []) this.out(`~${oid}\n`);
    if (this.missing === "print" || this.missing === "print-info") for (const [oid, l] of this.lost) this.out(this.missingLine(oid, l) + end);
    if (this.bisectVars) {
      if (!this.midpoint) return 1;
      this.showVars(this.midpoint);
    }
    if (this.counting && !this.bisectVars) {
      if (q.leftRight) this.out(`${t.left}\t${t.right}${q.cherryMark ? `\t${t.same}` : ""}\n`);
      else this.out(`${t.left + t.right}${q.cherryMark ? `\t${t.same}` : ""}\n`);
    }
    if (this.diskUsage !== "no") this.out(`${this.diskUsage === "human" ? humanBytes(this.size) : this.size}\n`);
    return 0;
  }

  private missingLine(oid: Oid, l: { type: ObjectType | null; path: BStr }): BStr {
    const info = this.missing === "print-info";
    if (this.nul) return `${oid}\0missing=yes${info && l.path !== "" ? `\0path=${l.path}` : ""}${info && l.type ? `\0type=${l.type}` : ""}`;
    return `${this.missingOnly ? "" : "?"}${oid}${info && l.path !== "" ? ` path=${l.path.includes(" ") ? `"${cEscape(l.path)}"` : quotePath(l.path)}` : ""}${info && l.type ? ` type=${l.type}` : ""}`;
  }

  private showVars(m: Midpoint): void {
    const good = this.candidates - m.reaches - 1;
    const bad = m.reaches - 1;
    if (this.bisectAll) this.out("------\n");
    this.out(`bisect_rev='${m.oid}'\nbisect_nr=${Math.max(good, bad)}\nbisect_good=${good}\nbisect_bad=${bad}\nbisect_all=${this.candidates}\nbisect_steps=${bisectSteps(this.candidates)}\n`);
  }

  // ---- bitmaps

  /** Answer from bitmaps, in the order they have. False when they cannot. */
  private fromBitmaps(): boolean {
    const { repo, query: q } = this;
    const { settings: s } = q;
    if (this.bisect || this.missing !== null || s.prune || s.maxCount >= 0 || !q.plain) return false;
    const index = openBitmaps(repo);
    if (!index || (!this.counting && this.diskUsage === "no" && !q.objects)) return false;
    const walk = BitmapWalk.run(repo, index, { include: q.include.map((x) => x.oid), exclude: q.exclude.map((x) => x.oid), filter: q.objectFilter, filterProvided: this.filterProvided });
    if (!walk) return false;
    const types: ObjectType[] = q.objects ? ["commit", "tree", "blob", "tag"] : ["commit"];
    const { skipPacks } = q;
    if (this.counting && !skipPacks) {
      for (const t of types) this.totals.right += walk.count(t);
      return true;
    }
    for (const o of walk.objects(types)) {
      if (skipPacks && repo.odb.packs().some((p) => skipPacks(p) && p.index.find(o.oid) >= 0)) continue;
      this.totals.right++;
      if (this.counting) continue;
      if (this.diskUsage !== "no") this.size += repo.odb.info(o.oid).diskSize;
      else this.out(o.oid + "\n");
    }
    return true;
  }
}

const together = (a: string, b: string): GitError => fatal(`options '${a}' and '${b}' cannot be used together`, "INVALID_ARGUMENT");

const firstLine = (s: BStr): BStr => {
  const nl = s.indexOf("\n");
  return nl < 0 ? s : s.slice(0, nl);
};
