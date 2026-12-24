import { Options } from "../cli/options.js";
import { addDiffOptions, type DiffOptions } from "../diff/options.js";
import { isFolded } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import type { Pack } from "../objects/pack.js";
import { promisedObjects } from "../objects/promised.js";
import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { approxidate, DATE_NORMAL } from "../util/date.js";
import { ExitError, fatal, type GitError } from "../util/errors.js";
import { Pathspec } from "../worktree/pathspec.js";
import { listWorktrees, type LinkedWorktree } from "../worktree/linked.js";
import { refuseBoth, requirePath } from "./arguments.js";
import { bisectTerms } from "./bisect-terms.js";
import { defaultDecorations, type Decorations } from "./decorations.js";
import { combineFilters, parseFilter, type FilterSpec } from "./filter.js";
import { followable } from "./follow.js";
import { alternateTips } from "../refs/alternates.js";
import { isPerWorktree, isValidRefName } from "../refs/names.js";
import type { RefStore } from "../refs/store.js";
import { LogOptions, optionValue, parseDate, wholeNumber } from "./log-options.js";
import { MessageFilter } from "./message-filter.js";
import { patchTwins } from "./patch-twins.js";
import type { Wanted } from "./parse.js";
import { expandRevision, type RevisionItem } from "./ranges.js";
import { RefSets } from "./ref-sets.js";
import { ReflogWalk, type ReflogStep } from "./reflog-walk.js";
import { ChangedPaths } from "../commit-graph/paths.js";
import { TagTargets } from "./tag-targets.js";
import { TreeComparer } from "./tree-same.js";
import { HistoryWalk, type Entry, type GraphLinks, type Start, type Step, type WalkHooks, type WalkSettings } from "./walk.js";

/** A commit as a history command sees it. */
export interface WalkedCommit extends CommitNode {
  /** Parents after history simplification. */
  readonly shown: readonly Oid[];
  /** Listed as the border only: its parents were not known at the time, so `shown` is empty. */
  readonly unread: boolean;
  /** With --graph. */
  readonly links?: GraphLinks;
  /** ">" or "<" for --left-right, "=" or "+" for --cherry-mark, "-" for boundary commits, "^" for hidden ones. */
  readonly mark: "" | "<" | ">" | "=" | "+" | "-" | "^";
  readonly boundary: boolean;
  /** On the excluded side. */
  readonly hidden: boolean;
  /** On the left of `a...b`. */
  readonly left: boolean;
  /** Has an equivalent on the other side (--cherry-mark). */
  readonly twin: boolean;
  /** With --children. */
  readonly children?: readonly Oid[];
  /** The argument that led here. */
  readonly source?: BStr;
  /** With --walk-reflogs. */
  readonly reflog?: ReflogStep;
}

/** What %m stands for. */
export const sideMark = (c: WalkedCommit): BStr => ("-=^".includes(c.mark || "?") ? c.mark : c.left ? "<" : ">");

export interface RevisionOptions {
  /** Revision to use when the arguments name none, usually "HEAD". */
  fallback?: BStr;
  /** Also accept diff options, storing them here. */
  diff?: DiffOptions;
  /** Asked about every option first, for commands with a meaning of their own for some. */
  own?: (option: BStr) => boolean;
  /** Called for arguments nobody understands; return how many were used, or 0 to refuse. */
  unknown?: (args: readonly BStr[], i: number) => number;
  /** Do not walk unless ranges are given, as `git show` does. */
  noWalk?: boolean;
  /** Keep `tree:path` and other objects instead of refusing them. */
  objects?: boolean;
  /** What short object names that could mean several things are likely to mean; ranges always prefer commits. */
  want?: Wanted;
  /** Told of named objects that are missing; true to go on without them. */
  lost?: (oid: Oid, name: BStr) => boolean;
  /** Take all refs of the other work trees with --all, not only their HEAD: whatever is left out may be deleted. */
  everything?: boolean;
  /** Only files at the top could be meant by a revision's name. */
  fromTop?: boolean;
  /** What is named gets compared; its history does not matter. */
  still?: boolean;
}

/** What the refs of a work tree begin with when seen from another one. */
const refsOf = (w: LinkedWorktree): BStr => (w.id === null ? "main-worktree/" : `worktrees/${w.id}/`);

const defaults = (): WalkSettings => ({
  sort: "none", firstParent: false, excludeFirstParentOnly: false, limited: false, prune: false, dense: true,
  simplifyHistory: true, simplifyMerges: false, removeEmpty: false, showPulls: false, ancestry: false,
  ancestryPath: null, boundary: false, maximalOnly: false, leftOnly: false, rightOnly: false, until: null,
  since: null, sinceAsFilter: null, minParents: 0, maxParents: -1, skip: 0, maxCount: -1, maxCountOldest: -1, reverse: false,
});

/** Everything `git log` and friends learn from revisions, limits and paths on the command line. */
export class RevisionQuery {
  /** Commits and other objects named directly, in order. */
  readonly include: RevisionItem[] = [];
  readonly exclude: RevisionItem[] = [];
  /** Both of the above in the order given. */
  readonly items: RevisionItem[] = [];
  readonly settings: WalkSettings = defaults();
  readonly log: LogOptions;
  readonly filter: MessageFilter;
  readonly diff: DiffOptions | null;
  paths: Pathspec = Pathspec.ALL;
  /** Paths as typed, relative to the current directory. */
  readonly pathArgs: BStr[] = [];
  walkReflogs = false;
  /** How many revisions came before that option: it only looks at the logs of those after it. */
  private beforeReflogs = { include: 0, exclude: 0 };
  noWalk: "sorted" | "unsorted" | null = null;
  leftRight = false;
  cherryMark = false;
  cherryPick = false;
  parents = false;
  children = false;
  /** --objects, --objects-edge and so on. */
  objects = false;
  edgeHint: boolean | "aggressive" = false;
  verifyObjects = false;
  /** Leave out objects in these packs. */
  skipPacks: ((p: Pack) => boolean) | null = null;
  /** List what a commit brings right after it. */
  inCommitOrder = false;
  objectFilter: FilterSpec | null = null;
  excludePromisor = false;
  ignoreMissing = false;
  /** The last name stood for nothing, which was let pass. */
  private missed = false;
  bisect = false;
  /** A revision, or an option that selects some, was given. */
  given = false;
  indexedObjects = false;
  simplifyByDecoration = false;
  /** The names that count for it. */
  decorations: Decorations | null = null;
  /** More to do on the way, for commands that need the machinery itself. */
  extraHooks: Pick<WalkHooks, "absent" | "collected" | "enough" | "trace"> = {};
  /** Compares commits below the chosen paths, if any; can be replaced. */
  comparer: TreeComparer | null = null;

  private not = false;
  private fallback: BStr | null;
  /** --stdin was among the arguments. */
  stdinGiven = false;
  private readonly sets: RefSets;
  private readonly diffTable: Options | null = null;

  constructor(
    readonly repo: Repository,
    private readonly o: RevisionOptions = {},
  ) {
    this.log = new LogOptions(repo);
    this.filter = new MessageFilter(repo);
    this.sets = new RefSets(repo);
    this.fallback = o.fallback ?? null;
    this.diff = o.diff ?? null;
    if (o.noWalk) this.noWalk = "sorted";
    if (o.diff) addDiffOptions((this.diffTable = new Options(repo.ctx, [])), o.diff);
  }

  static parse(repo: Repository, args: readonly BStr[], o: RevisionOptions = {}): RevisionQuery {
    const q = new RevisionQuery(repo, o);
    q.parse(args);
    return q;
  }

  // ---- reading arguments

  parse(args: readonly BStr[]): void {
    const { repo } = this;
    let end = args.indexOf("--");
    const paths: BStr[] = [];
    const dashDash = end >= 0;
    if (dashDash) paths.push(...args.slice(end + 1));
    else end = args.length;
    const head = args.slice(0, end);
    let options = true;
    /** The first argument that nobody knows. Everything else that may be wrong is told first. */
    let strange: BStr | null = null;
    for (let i = 0; i < head.length; i++) {
      const a = head[i]!;
      if (options && a.startsWith("-")) {
        if (a === "--end-of-options") {
          options = false;
          continue;
        }
        if (this.o.own?.(a)) continue;
        if (a === "--stdin") {
          if (this.stdinGiven) throw fatal("--stdin given twice?", "INVALID_ARGUMENT");
          this.stdinGiven = true;
          this.readStdin(paths);
          continue;
        }
        const last = this.option(head, i);
        if (last >= 0) {
          i = last;
          continue;
        }
        const used = this.o.unknown?.(head, i) ?? 0;
        if (used > 0) i += used - 1;
        else strange ??= a;
        continue;
      }
      if (this.revision(a)) {
        // Of `a^!` and `a^-` only `a` could be a file as well, and `a^@` never is one.
        if (!dashDash && !this.missed && !a.endsWith("^@")) refuseBoth(repo, a.replace(/^\^|\^(?:!|-\d*)$/g, ""), this.o.fromTop ? "" : undefined);
        continue;
      }
      if (dashDash || a.startsWith("^")) throw fatal(`bad revision '${a}'`, "REVISION_NOT_FOUND");
      const rest = head.slice(i);
      rest.forEach((p, k) => {
        requirePath(repo, p, k === 0);
      });
      paths.unshift(...rest);
      break;
    }
    this.pathArgs.push(...paths);
    this.finish();
    if (strange !== null) throw fatal(`unrecognized argument: ${strange}`, "INVALID_ARGUMENT");
  }

  /** Add what one argument names. False when it is no revision. */
  revision(arg: BStr, idsOnly = false): boolean {
    if (arg === "") return false;
    const { lost, want } = this.o;
    const promised = (oid: Oid): boolean => this.excludePromisor && promisedObjects(this.repo).has(oid);
    const list = expandRevision(this.repo, arg, { ignoreMissing: this.ignoreMissing, idsOnly, promised, ...(lost ? { lost } : {}), ...(want ? { want } : {}) });
    this.missed = !list;
    if (!list && !this.ignoreMissing) return false;
    for (const it of list ?? []) this.add(this.not ? { ...it, exclude: !it.exclude } : it);
    this.given = true;
    return true;
  }

  add(it: RevisionItem): void {
    if (it.exclude) this.noWalk = null;
    this.items.push(it);
    (it.exclude ? this.exclude : this.include).push(it);
  }
  addObject(oid: Oid, name: BStr, exclude = this.not, path?: BStr): void {
    this.add({ oid, name, exclude, implied: true, ...(path === undefined ? {} : { path }) });
  }

  private readStdin(paths: BStr[]): void {
    const { stdin } = this.repo.ctx;
    const outer = this.not;
    this.not = false;
    let options = true;
    let inPaths = false;
    for (let l = stdin.readLine(); l !== null; l = stdin.readLine()) {
      l = l.replace(/\r?\n?$/, "");
      if (inPaths) {
        paths.push(l);
        continue;
      }
      if (l === "") break;
      if (options && l.startsWith("-")) {
        if (l === "--") {
          inPaths = true;
          continue;
        }
        if (l === "--end-of-options") {
          options = false;
          continue;
        }
        if (this.pseudo([l], 0) < 0) throw fatal(`invalid option '${l}' in --stdin mode`, "INVALID_ARGUMENT");
        continue;
      }
      if (!this.revision(l, true)) throw fatal(`bad revision '${l}'`, "REVISION_NOT_FOUND");
    }
    this.not = outer;
  }

  /** Options that stand for revisions. Returns the last index used, or -1. */
  private pseudo(args: readonly BStr[], i: number): number {
    const { repo } = this;
    const a = args[i]!;
    const set = this.sets.option(args, i);
    if (set) {
      if (set.refs) {
        this.given = true;
        for (const r of set.refs) {
          if (r.oid === null) continue;
          if (!repo.odb.has(r.oid)) {
            if ((this.ignoreMissing && !r.broken) || this.excludePromisor || this.o.lost?.(r.oid, r.name)) continue;
            throw fatal(`bad object ${r.name}`, "OBJECT_NOT_FOUND");
          }
          this.add({ oid: r.oid, name: r.name, exclude: this.not, implied: true, ref: r.full });
        }
        if (a === "--all") this.addHeads(set.takes);
      }
      return set.last;
    }
    switch (a) {
      case "--reflog": this.addReflogs(); break;
      case "--not": this.not = !this.not; break;
      case "--no-walk": this.noWalk = "sorted"; break;
      case "--do-walk": this.noWalk = null; break;
      case "--indexed-objects":
        this.given = true;
        this.indexedObjects = true;
        this.addIndexed();
        break;
      case "--alternate-refs": this.addAlternates(); break;
      case "--bisect": this.addBisect(); break;
      case "--single-worktree": this.singleWorktree = true; break;
      default:
        if (!a.startsWith("--no-walk=")) return -1;
        if (a !== "--no-walk=sorted" && a !== "--no-walk=unsorted") {
          repo.ctx.error("invalid argument to --no-walk");
          return -1;
        }
        this.noWalk = a === "--no-walk=sorted" ? "sorted" : "unsorted";
    }
    return i;
  }
  private singleWorktree = false;

  private addAlternates(): void {
    for (const oid of alternateTips(this.repo)) {
      this.given = true;
      if (this.repo.odb.has(oid)) this.addObject(oid, ".alternate");
    }
  }
  private addHeads(takes: (name: BStr) => boolean): void {
    const { repo } = this;
    const head = repo.refs.oid("HEAD");
    if (head !== null && takes("HEAD")) this.addObject(head, "HEAD");
    if (this.singleWorktree) return;
    for (const w of listWorktrees(repo)) {
      if (w.current) continue;
      const name = refsOf(w) + "HEAD";
      if (w.head !== null && takes(name)) this.addObject(w.head, name);
      if (!this.o.everything) continue;
      const refs = repo.openRefs(w.gitDir);
      for (const dir of ["refs/bisect/", "refs/worktree/", "refs/rewritten/"]) for (const r of refs.list(dir)) if (r.oid !== null && takes(r.name)) this.addObject(r.oid, r.name);
    }
  }

  private addReflogs(): void {
    const { repo } = this;
    const seen = new Set<Oid>();
    const take = (refs: RefStore, names: Iterable<BStr>, where = ""): void => {
      for (const n of names) {
        if (!refs.hasReflog(n)) continue;
        for (const e of refs.reflog(n)) {
          for (const oid of [e.old, e.new]) {
            if (oid === repo.algo.nullOid || seen.has(oid)) continue;
            seen.add(oid);
            const type = repo.odb.tryInfo(oid)?.type;
            if (type === undefined) {
              if (!this.excludePromisor) repo.ctx.warning(`reflog of '${where}${n}' references pruned commits`);
              continue;
            }
            this.given = true;
            this.addObject(oid, "");
          }
        }
      }
    };
    take(repo.refs, repo.refs.backend.listReflogs());
    if (this.singleWorktree) return;
    for (const w of listWorktrees(repo)) {
      if (w.current) continue;
      const refs = repo.openRefs(w.gitDir);
      take(refs, refs.backend.listReflogs().filter(isPerWorktree), refsOf(w));
    }
  }

  private addIndexed(): void {
    const ix = this.repo.readIndex();
    for (const e of ix.rows) if ((e.mode & 0o170000) !== 0o160000 && !isFolded(e)) this.addObject(e.oid, "", this.not, e.path);
    const trees = (t: typeof ix.cacheTree, path: BStr): void => {
      if (!t) return;
      if (t.count >= 0 && t.oid !== null && this.repo.odb.has(t.oid)) this.addObject(t.oid, "", this.not, path);
      for (const [name, sub] of t.children) trees(sub, path === "" ? name : `${path}/${name}`);
    };
    trees(ix.cacheTree, "");
  }

  private addBisect(): void {
    const { repo } = this;
    const terms = bisectTerms(repo);
    this.given = this.bisect = true;
    const add = (start: BStr, not: boolean): void => {
      for (const r of repo.refs.list(`refs/bisect/${start}`)) if (r.oid !== null) this.addObject(r.oid, r.name, not);
    };
    add(terms.bad, this.not);
    add(terms.good, !this.not);
  }

  /** Any option. Returns the last index used, or -1. */
  option(args: readonly BStr[], i: number): number {
    let n = this.pseudo(args, i);
    if (n >= 0) return n;
    n = this.limit(args, i);
    if (n >= 0) return n;
    n = this.log.tryOption(args, i);
    if (n >= 0) {
      if (this.diff && /^--(no-)?abbrev(=|$)/.test(args[i]!)) this.diff.abbrev = this.log.abbrev === undefined ? -1 : this.log.abbrev;
      return n;
    }
    return this.diffTable?.tryOne(args, i, true) ?? -1;
  }

  private limit(args: readonly BStr[], i: number): number {
    const a = args[i]!;
    if (this.toggle(a)) return i;
    const { settings: s, filter } = this;
    const count = (v: BStr): void => {
      s.maxCount = wholeNumber(v);
      this.noWalk = null;
    };
    // The short forms do not say which end they mean.
    const short = (v: BStr): void => {
      if (s.maxCountOldest < 0) return count(v);
      s.maxCountOldest = wholeNumber(v);
    };
    if (/^-\d/.test(a)) {
      short(a.slice(1));
      return i;
    }
    if (a.startsWith("-n")) {
      if (a !== "-n") {
        short(a.slice(2));
        return i;
      }
      if (i + 1 >= args.length) {
        this.repo.ctx.error("-n requires an argument");
        throw new ExitError(128);
      }
      short(args[i + 1]!);
      return i + 1;
    }
    if (a.startsWith("--ancestry-path=")) {
      this.addPathCommit(a.slice(16));
      return i;
    }
    const seconds = (v: BStr): number => wholeNumber(v, "a number of seconds since epoch");
    const date = (v: BStr): number => approxidate(v, this.repo.ctx.clock).time;
    const eq = a.indexOf("=");
    const name = eq < 0 ? a : a.slice(0, eq);
    if (eq >= 0 && (name === "--min-parents" || name === "--max-parents")) {
      s[name === "--min-parents" ? "minParents" : "maxParents"] = wholeNumber(a.slice(eq + 1));
      return i;
    }
    if (name === "--max-count-oldest") {
      // A number that stands apart is looked at once more, as a revision.
      s.maxCountOldest = wholeNumber(optionValue(args, i, name)!.value);
      // The oldest are only known at the end.
      this.noWalk = null;
      return i;
    }
    if (a === "--default") {
      if (i + 1 >= args.length) {
        this.repo.ctx.error("bad --default argument");
        throw new ExitError(128);
      }
      this.fallback = args[i + 1]!;
      return i + 1;
    }
    const take: Record<string, (v: BStr) => void> = {
      "--max-count": count,
      "--skip": (v) => (s.skip = wholeNumber(v)),
      "--max-age": (v) => (s.since = seconds(v)),
      "--min-age": (v) => (s.until = seconds(v)),
      "--since": (v) => (s.since = date(v)),
      "--after": (v) => (s.since = date(v)),
      "--since-as-filter": (v) => (s.sinceAsFilter = date(v)),
      "--until": (v) => (s.until = date(v)),
      "--before": (v) => (s.until = date(v)),
      "--author": (v) => filter.add("author", v),
      "--committer": (v) => filter.add("committer", v),
      "--grep": (v) => filter.add("message", v),
      "--grep-reflog": (v) => filter.add("reflog", v),
      "--filter": (v) => (this.objectFilter = combineFilters(this.repo.ctx, this.objectFilter, parseFilter(v))),
    };
    const set = Object.hasOwn(take, name) ? take[name] : undefined;
    if (!set) return -1;
    const v = optionValue(args, i, name)!;
    set(v.value);
    return v.last;
  }

  private toggle(a: BStr): boolean {
    const { settings: s, filter } = this;
    switch (a) {
      case "--first-parent": s.firstParent = true; break;
      case "--exclude-first-parent-only": s.excludeFirstParentOnly = true; break;
      case "--ancestry-path": s.ancestryPath ??= []; break;
      case "-g":
      case "--walk-reflogs":
        this.walkReflogs = true;
        this.beforeReflogs = { include: this.include.length, exclude: this.exclude.length };
        break;
      case "--merge": this.merge = true; break;
      case "--topo-order": s.sort = "topo"; break;
      case "--date-order": s.sort = "date"; break;
      case "--author-date-order": s.sort = "author-date"; break;
      case "--simplify-merges":
        s.simplifyMerges = s.ancestry = true;
        s.simplifyHistory = false;
        break;
      case "--simplify-by-decoration": this.simplifyByDecoration = true; break;
      case "--full-history": s.simplifyHistory = false; break;
      case "--dense": s.dense = true; break;
      case "--sparse": s.dense = false; break;
      case "--show-pulls": s.showPulls = true; break;
      case "--remove-empty": s.removeEmpty = true; break;
      case "--merges": s.minParents = 2; break;
      case "--no-merges": s.maxParents = 1; break;
      case "--no-min-parents": s.minParents = 0; break;
      case "--no-max-parents": s.maxParents = -1; break;
      case "--boundary": s.boundary = true; break;
      case "--maximal-only": s.maximalOnly = true; break;
      case "--left-right": this.leftRight = true; break;
      case "--left-only":
      case "--right-only":
        if (a === "--left-only" ? s.rightOnly : s.leftOnly) throw together(a, this.cherry ? "--cherry" : a === "--left-only" ? "--right-only" : "--left-only");
        s[a === "--left-only" ? "leftOnly" : "rightOnly"] = true;
        break;
      case "--cherry":
        if (s.leftOnly) throw together("--cherry", "--left-only");
        this.cherry = this.cherryMark = s.rightOnly = true;
        s.maxParents = 1;
        break;
      case "--cherry-mark":
        if (this.cherryPick) throw together("--cherry-mark", "--cherry-pick");
        this.cherryMark = true;
        break;
      case "--cherry-pick":
        if (this.cherryMark) throw together("--cherry-pick", "--cherry-mark");
        this.cherryPick = true;
        break;
      case "--count": break;
      case "--parents": this.parents = true; break;
      case "--children": this.children = true; break;
      case "--reverse": s.reverse = !s.reverse; break;
      case "--ignore-missing": this.ignoreMissing = true; break;
      case "--objects": this.objects = true; break;
      case "--objects-edge": this.objects = this.edgeHint = true; break;
      case "--objects-edge-aggressive":
        this.objects = true;
        this.edgeHint = "aggressive";
        break;
      case "--verify-objects": this.objects = this.verifyObjects = true; break;
      case "--unpacked": this.skipPacks = () => true; break;
      case "--no-kept-objects":
      case "--no-kept-objects=on-disk": this.skipPacks = (p) => p.has("keep"); break;
      case "--in-commit-order": this.inCommitOrder = true; break;
      case "--no-filter": this.objectFilter = null; break;
      case "--exclude-promisor-objects": this.excludePromisor = true; break;
      case "--all-match": filter.allMatch = true; break;
      case "--invert-grep": filter.invert = true; break;
      case "-i":
      case "--regexp-ignore-case": filter.ignoreCase = true; break;
      case "--basic-regexp": filter.type = "basic"; break;
      case "-E":
      case "--extended-regexp": filter.type = "extended"; break;
      case "-F":
      case "--fixed-strings": filter.type = "fixed"; break;
      case "-P":
      case "--perl-regexp": filter.type = "perl"; break;
      default: return false;
    }
    return true;
  }
  private merge = false;
  private cherry = false;

  private addPathCommit(spec: BStr): void {
    const s = this.settings;
    const it = expandRevision(this.repo, spec, { single: true, want: "committish" });
    const oid = it && this.repo.peelTo(it[0]!.oid, "commit");
    if (!oid) {
      this.repo.ctx.error(`could not get commit for --ancestry-path argument ${spec}`);
      throw new ExitError(128);
    }
    s.ancestryPath = [...(s.ancestryPath ?? []), oid];
  }

  // ---- settling

  private finish(): void {
    const { repo, settings: s, log, filter } = this;
    if (this.merge) this.addMergeHeads();
    if (!this.given && this.fallback !== null) this.addFallback(this.fallback);
    const { diff } = this;
    if (diff?.follow) diff.follow = followable(repo, this.pathArgs, diff.followSet) && diff.follow;
    // The name changes on the way, so commits are only compared when it is their turn.
    if (this.pathArgs.length && !diff?.follow) this.paths = Pathspec.parse(repo, this.pathArgs);
    if (this.parents || log.graph) s.ancestry = true;
    if (this.simplifyByDecoration) {
      s.simplifyMerges = s.ancestry = true;
      s.simplifyHistory = false;
    }
    if (s.ancestryPath || log.wholeHistory || diff?.pickaxe.objects.length) s.simplifyHistory = false;
    if (s.sort === "none" && (log.graph || s.simplifyMerges)) s.sort = "topo";
    s.prune = !this.paths.empty || this.simplifyByDecoration;
    if (s.simplifyMerges || s.ancestryPath) s.limited = true;
    if (s.leftOnly || s.rightOnly || this.cherryMark || this.cherryPick || this.children) s.limited = true;
    const sorted = s.sort !== "none";
    // With a commit-graph, sorting needs no list of everything.
    const narrowed = s.limited || (sorted && this.repo.commitGraph === null);
    if (this.exclude.length || (sorted && !this.walkReflogs)) s.limited = true;
    if (s.maxCount < 0) s.maxCount = -1;
    if (s.skip < 0) s.skip = 0;
    this.refuseConflicts(narrowed);
    if (this.children) s.ancestry = true;
    if (log.encoding !== undefined) filter.encoding = log.encoding;
    filter.prepare();
    if (diff && filter.ignoreCase) diff.pickaxe.ignoreCase = true;
    if (this.walkReflogs) this.openReflogs();
    else if (filter.uses("reflog")) throw fatal("the option '--grep-reflog' requires '--walk-reflogs'", "INVALID_ARGUMENT");
    if (s.ancestryPath && !s.ancestryPath.length && !this.exclude.length && !this.noWalk && !this.o.still) throw fatal("--ancestry-path given but there are no bottom commits", "INVALID_ARGUMENT");
  }

  private refuseConflicts(narrowed: boolean): void {
    const { settings: s, log } = this;
    if (log.combinedAllPaths && log.mergeDiff !== "combined" && log.mergeDiff !== "dense") throw fatal("--combined-all-paths makes no sense without -c or --cc", "INVALID_ARGUMENT");
    if (s.maxCountOldest >= 0) {
      if (s.maxCount >= 0) throw together("--max-count", "--max-count-oldest");
      if (s.skip > 0) throw together("--skip", "--max-count-oldest");
    }
    const needsGraph = log.graphLaneLimit > 0 ? "--graph-lane-limit" : log.graphIndent !== null ? "--[no-]graph-indent" : null;
    if (needsGraph !== null && !log.graph) throw fatal(`the option '${needsGraph}' requires '--graph'`, "INVALID_ARGUMENT");
    if (log.graph && log.linearBreak !== null) throw together("--show-linear-break", "--graph");
    if (this.walkReflogs) {
      const bad = this.exclude[this.beforeReflogs.exclude];
      if (bad) throw fatal(`cannot walk reflogs for ${bad.name}`, "INVALID_ARGUMENT");
      if (narrowed) throw fatal("cannot combine --walk-reflogs with history-limiting options", "INVALID_ARGUMENT");
      if (log.graph) throw together("--graph", "--walk-reflogs");
    }
    if ((s.ancestry || log.graph) && this.children) throw together("--parents", "--children");
    if (this.objectFilter && !this.objects) throw fatal("object filtering requires --objects", "INVALID_ARGUMENT");
    if (log.graph) {
      if (s.reverse) throw together("--graph", "--reverse");
      if (this.noWalk) throw together("--no-walk", "--graph");
    }
    if (s.reverse && this.walkReflogs) throw together("--reverse", "--walk-reflogs");
    if (s.boundary && s.maximalOnly) throw together("--boundary", "--maximal-only");
  }

  private addFallback(name: BStr): void {
    const { repo } = this;
    const it = expandRevision(repo, name, { quiet: true, single: true });
    if (!it) {
      const branch = repo.headRef();
      if (branch && isValidRefName(branch) && repo.refs.oid(branch) === null) throw fatal(`your current branch '${branch.replace(/^refs\/heads\//, "")}' does not have any commits yet`, "REVISION_NOT_FOUND");
      throw fatal("your current branch appears to be broken", "REVISION_NOT_FOUND");
    }
    it.forEach((x) => this.add(x));
    this.given = true;
  }

  /** Take the only revision there is as the start of a range that ends at HEAD. */
  rangeFromOnly(): void {
    const [it] = this.items;
    this.items.length = this.include.length = this.exclude.length = 0;
    this.add({ ...it!, exclude: true, turned: true });
    this.addFallback("HEAD");
    this.settings.limited = true;
  }

  /** --merge: both sides of an operation in progress, and the paths in conflict or, without any, all of them. */
  private addMergeHeads(): void {
    const { repo } = this;
    const other = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"].find((n) => repo.refs.oid(n) !== null);
    if (other === undefined) throw fatal("--merge requires an ongoing merge, cherry-pick, revert or rebase", "INVALID_ARGUMENT");
    const list = expandRevision(repo, `HEAD...${other}`);
    list?.forEach((it) => this.add(it));
    this.given = true;
    const wanted = this.pathArgs.length ? Pathspec.parse(repo, this.pathArgs) : Pathspec.ALL;
    this.pathArgs.length = 0;
    const seen = new Set<BStr>();
    for (const e of repo.readIndex().rows) {
      if (e.stage === 0 || seen.has(e.path) || !wanted.matches(e.path, false)) continue;
      seen.add(e.path);
      this.pathArgs.push(`:(top,literal)${e.path}`);
    }
    this.settings.limited = true;
  }

  // ---- walking

  private reflogs: ReflogWalk | null = null;
  private openReflogs(): void {
    const { log, repo } = this;
    const config = repo.config.get("log.date");
    const mode = log.date ?? (config === null ? DATE_NORMAL : parseDate(repo, config));
    this.reflogs = new ReflogWalk(repo, log.dateGiven ? mode : null, mode);
    for (const it of this.include.slice(this.beforeReflogs.include)) if (it.name !== "" && repo.odb.tryInfo(it.oid)?.type === "commit") this.reflogs.add(it.name);
  }

  /** Selects by nothing but what is reachable from where. */
  get plain(): boolean {
    const s = this.settings;
    const own = { ...defaults(), limited: s.limited, sort: s.sort, simplifyHistory: s.simplifyHistory, maximalOnly: s.maximalOnly };
    return !this.walkReflogs && !this.leftRight && !this.cherryMark && !this.cherryPick && !this.filter.active && JSON.stringify(own) === JSON.stringify(s);
  }

  /** The commits among the revisions, tags followed. */
  starts(): Start[] {
    const out: Start[] = [];
    const targets = new TagTargets(this.repo, this.items, (oid) => this.excludePromisor || (this.o.lost?.(oid, "") ?? false));
    for (const it of this.items) {
      const oid = targets.commit(it);
      if (oid === null) continue;
      out.push({ oid, hidden: it.exclude, left: it.side === "left", bottom: it.exclude && !it.turned, name: it.name });
    }
    return out;
  }

  private hooks(): WalkHooks {
    const { repo, filter } = this;
    const cmp = this.settings.prune ? (this.comparer ?? new TreeComparer(repo, this.paths)) : null;
    const names = this.simplifyByDecoration ? (this.decorations ?? defaultDecorations(repo)) : null;
    const filters = cmp && !this.comparer && !this.walkReflogs ? ChangedPaths.of(repo, this.paths) : null;
    const { skipPacks } = this;
    const packed = skipPacks ? (oid: Oid): boolean => repo.odb.packs().some((p) => skipPacks(p) && p.index.find(oid) >= 0) : null;
    const h: WalkHooks = {
      ...this.extraHooks,
      compare: (c, p) => {
        if (names && p !== null) {
          if (names.get(c.oid).length) return "different";
          if (this.paths.empty) return "same";
        }
        const quick = filters && p?.oid === c.parents[0] ? filters.unchanged(c) : null;
        if (quick) return "same";
        const change = cmp!.compare(p === null ? repo.algo.emptyTree : p.tree, c.tree);
        if (quick === false && change === "same") filters!.wasWrong();
        return change;
      },
      accept: (c, step) => filter.matches(c.oid, step?.entry.message ?? null) && !packed?.(c.oid),
    };
    if (this.cherryMark || this.cherryPick) h.twins = (l, r) => patchTwins(repo, l, r, this.paths);
    return h;
  }

  /** The machinery for one walk, for callers that need more than the list. */
  machine(): HistoryWalk {
    const w = new HistoryWalk(this.repo, { ...this.settings, dropTwins: this.cherryPick }, this.hooks());
    if (this.children) w.children = new Map();
    return w;
  }

  *walk(w = this.machine()): Generator<WalkedCommit> {
    let steps: Iterable<Step>;
    if (this.reflogs) steps = w.along(this.reflogs.run(this.exclude.map((x) => x.oid)));
    else {
      w.start(this.starts());
      steps = this.noWalk ? w.only(this.noWalk === "sorted") : w.run();
    }
    for (const s of steps) yield this.present(w, s);
  }

  /** The excluded commits next to those of a range and, for a closer look, all others that were named or met. */
  *edges(w: HistoryWalk, list: readonly Entry[]): Generator<CommitNode> {
    if (this.edgeHint !== "aggressive") {
      yield* w.borders(list);
      return;
    }
    const seen = new Set<Oid>();
    const kept = new Set(list);
    for (const e of w.found.length ? w.found : list) {
      for (const n of e.hidden ? [e.node] : kept.has(e) ? w.borders([e]) : []) {
        if (seen.has(n.oid)) continue;
        seen.add(n.oid);
        yield n;
      }
    }
    for (const n of this.excluded(w)) if (!seen.has(n.oid)) yield n;
  }

  /** Named commits, not by way of tags, that are excluded in the end. */
  *excluded(w: HistoryWalk): Generator<CommitNode> {
    for (const it of this.items) {
      if (this.repo.odb.tryInfo(it.oid)?.type !== "commit") continue;
      const e = w.entry(it.oid);
      if (e.hidden) yield e.node;
    }
  }

  /** One commit on its own, if the options let it pass. Call it again with the same `w`: commits are shown once. */
  *single(w: HistoryWalk, start: Start): Generator<WalkedCommit> {
    w.start([start]);
    for (const s of w.only(false)) yield this.present(w, s);
  }

  private present(w: HistoryWalk, step: Step): WalkedCommit {
    const e: Entry = step.entry;
    const { oid, tree, parents, date, generation, order } = e.node;
    const c = { oid, tree, parents, date, generation, order, shown: e.parents, unread: e.unread, mark: this.mark(e, step.boundary), boundary: step.boundary, hidden: e.hidden, left: e.left, twin: e.twin, source: e.source ?? undefined };
    const extra: { children?: readonly Oid[]; reflog?: ReflogStep; links?: GraphLinks } = {};
    if (this.log.graph) extra.links = w.links(e);
    if (w.children) extra.children = w.children.get(oid) ?? [];
    if (step.reflog) extra.reflog = step.reflog;
    return Object.assign(c, extra);
  }

  private mark(e: Entry, boundary: boolean): WalkedCommit["mark"] {
    if (boundary) return "-";
    if (e.hidden) return "^";
    if (this.cherryMark && e.twin) return "=";
    if (this.leftRight) return e.left ? "<" : ">";
    return this.cherryMark && !this.log.graph ? "+" : "";
  }
}

const together = (a: string, b: string): GitError => fatal(`options '${a}' and '${b}' cannot be used together`, "INVALID_ARGUMENT");
