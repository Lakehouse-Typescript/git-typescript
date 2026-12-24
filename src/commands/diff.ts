import { Invocation } from "../cli/command.js";
import { isUsageRequest, Options, USAGE } from "../cli/options.js";
import type { Config } from "../config/config.js";
import { showCombined } from "../diff/combined.js";
import { diffFiles, diffTreeIndex, side, type RefreshOption } from "../diff/compare.js";
import { sideBytes, sideSize } from "../diff/content.js";
import { FileComparison } from "../diff/no-index.js";
import { addDiffOptions, DiffOptions } from "../diff/options.js";
import { diffStatus, warnRenameLimit, type ShowContext } from "../diff/output.js";
import { diffOutput, prepareDiff, runDiff } from "../diff/run.js";
import type { DiffPair, DiffSide } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import type { Index } from "../index/index.js";
import { isLnk, isReg, S_IFGITLINK, S_IFMT } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { unwrapTags } from "../revision/objects.js";
import type { RevisionItem } from "../revision/ranges.js";
import { RevisionQuery } from "../revision/rev-list.js";
import { protectedConfig } from "../setup.js";
import { bytesEqual, type BStr } from "../util/bytes.js";
import { autoColor } from "../util/color.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { usesUtf8 } from "../util/regex.js";
import { Attributes } from "../worktree/attributes.js";
import { hostWithoutRepository, LooseFiles } from "../worktree/loose-files.js";
import { Pathspec } from "../worktree/pathspec.js";
import { baseWithHead, betweenTrees, combiner } from "./diff-plumbing.js";
import { COMMON_DIFF_HELP, completeDiffOptions } from "./diff-usage.js";

const DIFF_USAGE = `usage: git diff [<options>] [<commit>] [--] [<path>...]
   or: git diff [<options>] --cached [--merge-base] [<commit>] [--] [<path>...]
   or: git diff [<options>] [--merge-base] <commit> [<commit>...] <commit> [--] [<path>...]
   or: git diff [<options>] <commit>...<commit> [--] [<path>...]
   or: git diff [<options>] <blob> <blob>
   or: git diff [<options>] --no-index [--] <path> <path> [<pathspec>...]
${COMMON_DIFF_HELP}
`;

export function diff(c: Invocation): number {
  const { args, maybeRepo: repo } = c;
  let at = 0;
  let asked = false;
  for (; at < args.length; at++) {
    const a = args[at]!;
    if (a === "--") {
      at++;
      break;
    }
    if (a[0] !== "-" || a === "-") break;
    if (a === "--no-index") asked = true;
  }
  const names = args.slice(at);
  if (asked) return compareFiles(c, false);
  if (!repo) return compareFiles(c, true);
  if (names.length === 2 && names.some((n) => repo.workTree !== null && repo.tryRepoPath(n) === null)) return compareFiles(c, true);
  return new RepositoryDiff(c, repo).run();
}

/** Two files or directories, whether or not a repository knows them. */
function compareFiles(c: Invocation, guessed: boolean): number {
  const { ctx, maybeRepo: repo } = c;
  const config: Config = repo?.config ?? protectedConfig(ctx);
  const d = new DiffOptions(repo);
  d.utf8 = usesUtf8(ctx.env);
  d.loadUiConfig(config);
  d.abbrev = -1;
  const p = new Options(ctx, ["git diff --no-index [<options>] <path> <path> [<pathspec>...]"]);
  p.flag("no-index", "", () => undefined, { hidden: true });
  addDiffOptions(p, d);
  const names = p.parse(c.args);
  const [first, second, ...limits] = names;
  if (first === undefined || second === undefined) {
    if (guessed) ctx.warning("Not a git repository. Use --no-index to compare two paths outside a working tree");
    throw p.usageError();
  }
  if (d.formats.size === 0) d.formats.add("patch");
  d.relative = null;
  d.nameSides("1", "2");
  d.finish();
  if (!d.exitCode) c.page();
  const named = Attributes.asNamed(repo ?? { ctx, config });
  const cx: ShowContext = { ctx, config, named, out: diffOutput(ctx, d) };
  if (d.color === "auto") d.color = autoColor(ctx, config, cx.out) ? "always" : "never";
  d.exitCode = true;
  const limit = (directories: boolean): Pathspec | null => {
    if (!limits.length) return null;
    if (!directories) {
      ctx.warning("Limiting comparison with pathspecs is only supported if both paths are directories.");
      throw p.usageError();
    }
    return Pathspec.parse({ ctx, prefix: "", workTree: null }, limits, { reject: ["top", "attr"], anyTree: true });
  };
  let loose: LooseFiles | undefined;
  const files = (): LooseFiles => (loose ??= new LooseFiles(repo ?? hostWithoutRepository(ctx, config), repo, named));
  const compare = (o: DiffOptions): void => runDiff(new FileComparison(ctx, o, files).compare(first, second, limit), o, cx);
  compare(d);
  const status = diffStatus(d);
  if (status || !(d.has("summary") || d.has("dirstat"))) return status;
  // These formats alone do not tell whether there are changes.
  const quiet = d.clone();
  quiet.formats = new Set(["no-output"]);
  compare(quiet);
  return diffStatus(quiet);
}

class RepositoryDiff {
  private readonly d: DiffOptions;
  private readonly q: RevisionQuery;
  /** Options that only some kinds of comparison know. */
  private readonly own: BStr[] = [];
  private readonly trees: RevisionItem[] = [];
  private readonly blobs: RevisionItem[] = [];

  constructor(
    private readonly c: Invocation,
    private readonly repo: Repository,
  ) {
    this.d = new DiffOptions(repo);
    this.d.loadUiConfig(repo.config);
    this.d.recursive = true;
    this.d.abbrev = -1;
    this.q = new RevisionQuery(repo, {
      diff: this.d,
      objects: true,
      still: true,
      unknown: (args, i) => {
        this.own.push(args[i]!);
        return 1;
      },
    });
  }

  private usage(msg?: string): ExitError {
    if (msg !== undefined) this.c.ctx.error(msg);
    this.c.ctx.err(DIFF_USAGE);
    return new ExitError(USAGE);
  }
  /** Take one of `known` from the special options; any other is an error. */
  private special(known: readonly BStr[]): Set<BStr> {
    for (const o of this.own) if (!known.includes(o)) throw this.usage();
    return new Set(this.own);
  }

  run(): number {
    const { c, d, q, repo } = this;
    if (isUsageRequest(c.args)) throw this.usage(c.args[0] === "-h" ? undefined : `invalid option: ${c.args[0]}`);
    completeDiffOptions(c);
    q.parse(c.args);
    const merges = q.log.mergeDiff;
    if (q.log.combinedAllPaths && merges !== "combined" && merges !== "dense") throw fatal("--combined-all-paths makes no sense without -c or --cc");
    if (d.formats.size === 0) d.formats.add("patch");
    if (!q.given && this.own.some((o) => o === "--cached" || o === "--staged")) this.addHead();
    this.sort();
    const cx = prepareDiff(repo, d, q.pathArgs);
    if (!d.exitCode) {
      c.page();
      if (d.outputFile === null) cx.out = d.output = c.ctx.stdout;
    }
    this.compare(cx);
    warnRenameLimit(d);
    return diffStatus(d);
  }

  private addHead(): void {
    const { repo } = this;
    const head = repo.head();
    this.trees.push({ name: "HEAD", exclude: false, oid: head ?? repo.algo.emptyTree });
  }

  private sort(): void {
    const { repo } = this;
    for (const it of this.q.items) {
      const { oid, type, tags } = unwrapTags(repo, it.oid);
      const said = tags[tags.length - 1]?.type;
      if (said !== undefined && said !== type) {
        if (type) repo.ctx.error(`object ${oid} is a ${said}, not a ${type}`);
        throw fatal(`invalid object '${it.name}' given.`);
      }
      if (type === "commit" || type === "tree") this.trees.push(it);
      else {
        if (this.blobs.length === 2) throw fatal(`more than two blobs given: '${it.name}'`);
        this.blobs.push({ ...it, oid });
      }
    }
  }

  private compare(cx: ShowContext): void {
    const { trees, blobs, q } = this;
    const paths = q.pathArgs.length;
    if (blobs.length) {
      if (trees.length || (blobs.length === 1 ? paths !== 1 : paths !== 0)) throw this.usage();
      this.special([]);
      this.compareBlobs(cx);
      return;
    }
    const ranges = trees.filter((t) => t.side === "right").length;
    if (ranges || trees.some((t) => t.exclude && !t.implied && !q.pathArgs.includes(t.name))) this.checkRanges();
    if (this.own.includes("--merge-base") && trees.length && (ranges || trees.some((t) => t.exclude))) throw fatal("--merge-base does not work with ranges");
    if (ranges) {
      this.special([]);
      const base = trees.filter((t) => t.implied);
      if (base.length > 1) this.c.ctx.warning(`${this.rangeText()}: multiple merge bases, using ${base[0]!.oid}`);
      if (!base.length) throw fatal(`${this.rangeText()}: no merge base`);
      this.compareTrees(base[0]!.oid, trees.find((t) => t.side === "right")!.oid, cx);
    } else if (trees.length === 0) this.files(cx);
    else if (trees.length === 1) this.index(trees[0]!, cx);
    else if (trees.length === 2) {
      const opts = this.special(["--merge-base"]);
      let [a, b] = trees as [RevisionItem, RevisionItem];
      if (b.exclude) [a, b] = [b, a];
      const from = opts.has("--merge-base") ? baseWithHead(this.c, a, b) : a.oid;
      this.compareTrees(from, b.oid, cx);
    } else {
      this.special([]);
      this.combined(cx);
    }
  }

  private rangeText(): BStr {
    const [a, b] = ["left", "right"].map((s) => this.trees.find((t) => t.side === s)!.name);
    return `${a}...${b}`;
  }

  /** One `a...b` or `a..b` is fine, anything beside it is not. */
  private checkRanges(): void {
    const symmetric = this.trees.some((t) => t.side === "right");
    const named = this.trees.filter((t) => !t.implied).length;
    if (symmetric && named > 2) throw this.usage();
    if (!symmetric && this.c.args.some((a) => /[^.]\.\.[^.]|^\.\.[^.]|[^.]\.\.$/.test(a)) && named > 2) throw this.usage();
  }

  private pairs(list: DiffPair[], cx: ShowContext): void {
    runDiff(list, this.d, cx);
  }
  /** Show what `compare` finds, and keep what it learned about files that only look changed. */
  private withFiles(cx: ShowContext, compare: (ix: Index, o: RefreshOption) => DiffPair[]): void {
    const { repo } = this;
    const ix = repo.readIndex();
    const refresh = repo.config.bool("diff.autorefreshindex", true);
    const counts = refresh || this.d.exitCode ? (one: DiffSide, two: DiffSide): boolean => this.changed(one, two, cx) : undefined;
    this.pairs(compare(ix, { refresh, counts }), cx);
    if (ix.changed) ix.tryWrite(true);
  }
  /** False for files of the work tree that have the old content again. */
  private changed(one: DiffSide, two: DiffSide, cx: ShowContext): boolean {
    const file = one.worktree ? one : two;
    if (!file.worktree || one.mode !== two.mode || (file.mode & S_IFMT) === S_IFGITLINK) return true;
    if (cx.wt!.converter().isIdentity(file.path)) {
      const st = cx.wt!.lstat(file.path);
      if (st && st.size !== sideSize(file === one ? two : one, this.repo, cx)) return true;
    }
    return !bytesEqual(sideBytes(one, this.repo, cx), sideBytes(two, this.repo, cx));
  }
  private treeOf(oid: Oid): Oid {
    const t = this.repo.peelTo(oid, "tree");
    if (t === null) throw fatal(`unable to read tree (${oid})`);
    return t;
  }

  private compareTrees(a: Oid, b: Oid, cx: ShowContext): void {
    this.pairs(betweenTrees(this.repo, this.treeOf(a), this.treeOf(b), this.d, cx), cx);
  }

  private files(cx: ShowContext): void {
    const { repo, d, q } = this;
    const { mergeDiff } = q.log;
    let stage = q.settings.maxCount >= 0 ? q.settings.maxCount : undefined;
    for (const o of this.own) {
      if (o === "--base") stage = 1;
      else if (o === "--ours") stage = 2;
      else if (o === "--theirs") stage = 3;
      else if (o === "-0") stage = 0;
      else if (o !== "-q") throw this.usage(`invalid option: ${o}`);
    }
    repo.enterWorkTree();
    d.nameSides("i", "w");
    const asked = mergeDiff === "combined" || mergeDiff === "dense";
    const combine = asked || (stage === undefined && d.has("patch")) ? combiner(d, cx, mergeDiff !== "combined") : undefined;
    this.withFiles(cx, (ix, o) => diffFiles(repo, ix, cx.wt!, d, { stage, combine, ...o }));
  }

  private index(tree: RevisionItem, cx: ShowContext): void {
    const { repo, d, q } = this;
    const opts = this.special(["--cached", "--staged", "--merge-base"]);
    const cached = opts.has("--cached") || opts.has("--staged");
    if (q.settings.maxCount >= 0) throw this.usage();
    if (!cached) repo.enterWorkTree();
    d.nameSides("c", cached ? "i" : "w");
    const { mergeDiff } = q.log;
    const combine = mergeDiff === "combined" || mergeDiff === "dense" ? combiner(d, cx, mergeDiff === "dense") : undefined;
    const from = opts.has("--merge-base") ? baseWithHead(this.c, tree) : tree.oid;
    this.withFiles(cx, (ix, o) => diffTreeIndex(repo, this.treeOf(from), ix, cx.wt ?? null, d, { cached, combine, ...o }));
  }

  /** The first tree named itself is the result of merging the others. */
  private combined(cx: ShowContext): void {
    const { trees, d, q, repo } = this;
    const at = Math.max(0, trees.findIndex((t) => !(t.implied && t.exclude)));
    const parents = trees.filter((_, i) => i !== at).map((t) => this.treeOf(t.oid));
    showCombined(repo, parents, this.treeOf(trees[at]!.oid), d, { ...cx, dense: q.log.mergeDiff !== "combined", allPaths: q.log.combinedAllPaths });
  }

  private compareBlobs(cx: ShowContext): void {
    const { blobs, d, q } = this;
    const blob = (b: RevisionItem, name: BStr): DiffSide => side(b.path ?? name, b.mode ?? 0o100644, b.oid);
    const [a, b] = blobs as [RevisionItem, RevisionItem | undefined];
    let one: DiffSide;
    let two: DiffSide;
    if (b) {
      one = blob(a, a.name);
      two = blob(b, b.name);
    } else {
      d.nameSides("o", "w");
      two = this.file(q.pathArgs[0]!, cx);
      one = blob(a, two.path);
      if (a.mode === undefined) one.mode = two.mode;
    }
    if (one.mode === two.mode && one.oid === two.oid) return;
    if (d.reverse) [one, two] = [two, one];
    this.pairs([{ one, two, status: "M", score: 0 }], cx);
  }

  private file(name: BStr, cx: ShowContext): DiffSide {
    const { repo } = this;
    const path = repo.tryRepoPath(name);
    const wt = cx.wt;
    if (path === null || !wt) throw fatal(`'${name}' is outside repository`);
    const st = wt.lstat(path);
    if (!st) throw fatal(`failed to stat '${path}': ${strerror({ code: "ENOENT" })}`);
    if (!isReg(st.mode) && !isLnk(st.mode)) throw fatal(`'${path}': not a regular file or symlink`);
    return side(path, wt.modeFor(st), repo.algo.nullOid, { worktree: true });
  }
}
