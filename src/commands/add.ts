import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { conflictMarker } from "../diff/check.js";
import type { Index, IndexEntry } from "../index/index.js";
import { isReg } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { advise } from "../util/advice.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { AddMenu } from "../worktree/add-menu.js";
import { PathspecFile } from "../worktree/arguments.js";
import { Ignore } from "../worktree/ignore.js";
import { stageEdited } from "../worktree/patch-edit.js";
import { PatchOptions, selectPatches } from "../worktree/patch-select.js";
import { Pathspec, type PathspecItem } from "../worktree/pathspec.js";
import { loadSparse } from "../worktree/sparse.js";
import { ignoredByName, refuseDetours, refuseEmptySubmodule, reportRefresh, reportSparse, Stager } from "../worktree/stage.js";
import { listUntracked } from "../worktree/untracked.js";
import { WorkTree } from "../worktree/worktree.js";

export async function add(c: Invocation): Promise<number> {
  const { ctx } = c;
  const o = {
    dryRun: false, verbose: false, interactive: false, patch: false, edit: false, force: false,
    update: false, renormalize: false, resolved: false, intent: false, refresh: false, ignoreMissing: false, sparse: false, embedded: true,
  };
  let all: boolean | null = null;
  let skipErrors: boolean | null = null;
  let chmod: BStr | null = null;
  const from = new PathspecFile();
  const picks = new PatchOptions();
  const opts = new Options(ctx, ["git add [<options>] [--] <pathspec>..."])
    .bool("n,dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("v,verbose", "be verbose", (v) => (o.verbose = v))
    .group("")
    .bool("i,interactive", "interactive picking", (v) => (o.interactive = v))
    .bool("p,patch", "select hunks interactively", (v) => (o.patch = v));
  picks.declareAdvance(opts);
  picks.declareContext(opts);
  opts
    .bool("e,edit", "edit current diff and apply", (v) => (o.edit = v))
    .bool("f,force", "allow adding otherwise ignored files", (v) => (o.force = v))
    .bool("u,update", "update tracked files", (v) => (o.update = v))
    .bool("renormalize", "renormalize EOL of tracked files (implies -u)", (v) => (o.renormalize = v))
    .bool("resolved", "add conflict-resolved tracked files", (v) => (o.resolved = v))
    .bool("N,intent-to-add", "record only the fact that the path will be added later", (v) => (o.intent = v))
    .bool("A,all", "add changes from all tracked and untracked files", (v) => (all = v))
    .bool("ignore-removal", "ignore paths removed in the working tree (same as --no-all)", (v) => (all = !v))
    .bool("refresh", "don't add, only refresh the index", (v) => (o.refresh = v))
    .bool("ignore-errors", "just skip files which cannot be added because of errors", (v) => (skipErrors = v))
    .bool("ignore-missing", "check if - even missing - files are ignored in dry run", (v) => (o.ignoreMissing = v))
    .bool("sparse", "allow updating entries outside of the sparse-checkout cone", (v) => (o.sparse = v))
    .str("chmod", "(+|-)x", "override the executable bit of the listed files", (v) => (chmod = v), { hint: "(+|-)x" })
    .bool("warn-embedded-repo", "warn when adding an embedded repository", (v) => (o.embedded = v), { hidden: true });
  from.declare(opts);
  const given = opts.parse(c.args);

  const { repo } = c;
  const ignoreErrors = skipErrors ?? repo.config.bool("add.ignore-errors", repo.config.bool("add.ignoreerrors", false));
  const interactive = o.interactive || o.patch;
  picks.check(interactive, "--interactive/--patch");
  if (interactive) {
    if (o.dryRun) throw fatal("options '--dry-run' and '--interactive/--patch' cannot be used together");
    if (from.file !== null) throw fatal("options '--pathspec-from-file' and '--interactive/--patch' cannot be used together");
    if (o.patch) await selectPatches(repo, { verb: "Stage", where: "", change: "index" }, given, picks);
    else await new AddMenu(repo, given, picks).run();
    return 0;
  }
  if (o.edit) {
    if (from.file !== null) throw fatal("options '--pathspec-from-file' and '--edit' cannot be used together");
    await stageEdited(repo, given);
    return 0;
  }

  if (chmod !== null && chmod !== "+x" && chmod !== "-x") throw fatal(`--chmod param '${chmod}' must be either -x or +x`);
  if (o.update && all === true && o.resolved) throw fatal("options '-u/--update', '-A/--all', and '--resolved' cannot be used together");
  if (o.update && all === true) throw fatal("options '-u/--update' and '-A/--all' cannot be used together");
  if (o.resolved && o.update) throw fatal("options '-u/--update' and '--resolved' cannot be used together");
  if (o.resolved && all === true) throw fatal("options '-A/--all' and '--resolved' cannot be used together");
  if (o.ignoreMissing && !o.dryRun) throw fatal("the option '--ignore-missing' requires '--dry-run'");
  const wholeTree = o.resolved || o.update || all === true;
  if (o.renormalize) o.update = true;

  const paths = from.args(ctx, given);
  if (paths.length === 0 && !wholeTree) {
    ctx.err("Nothing specified, nothing added.\n");
    advise(ctx, repo.config, "addEmptyPathspec", "Maybe you wanted to say 'git add .'?");
    return 0;
  }

  using lock = repo.lockIndex();
  const ix = repo.readIndex();
  const wt = new WorkTree(repo, () => ix);
  refuseEmptySubmodule(ix, repo.prefix);
  const spec = Pathspec.parse(repo, paths, { preferFull: true }, () => wt.converter().attributes);
  refuseDetours(ix, wt, spec);
  const stager = new Stager(repo, ix, wt, {
    verbose: o.verbose, dryRun: o.dryRun, ignoreErrors, intent: o.intent, keepRemoved: all === false && !o.update, sparse: o.sparse, force: o.force, warnEmbedded: o.embedded,
  });

  let status = 0;
  using fresh = repo.newObjects();
  if (o.refresh) status = refresh(repo, ix, wt, spec, o.verbose);
  else {
    const untracked = o.update || o.resolved ? [] : listUntracked(repo, ix, { pathspec: spec, overFiles: true, ...(o.force ? { ignore: null } : {}) }).untracked;
    const beyond = new Set<BStr>();
    checkMatches(ix, spec, (e) => stager.outside(e.path, e), untracked, { exempt: (it) => !it.glob && !it.icase && (it.match === "" || ctx.fs.lstat(wt.abs(it.match)) !== null), missing: o.ignoreMissing, beyond });
    if (beyond.size) {
      reportSparse(repo, [...beyond]);
      status = 1;
    }
    if (o.resolved) {
      const done = resolved(ix, wt, spec);
      stager.changes(spec, { only: (p) => done.has(p) });
    } else if (o.renormalize) stager.renormalize(spec);
    else {
      const ignored = o.update || o.force ? [] : ignoredByName(repo, ix, wt, spec);
      const unknown = o.update && !ignoreErrors ? unknownArguments(ix, spec) : [];
      stager.changes(spec);
      for (const it of unknown) ctx.error(`pathspec '${it.original}' did not match any file(s) known to git`, "NOT_FOUND");
      if (unknown.length) return 128;
      if (!o.update && !o.force && complainIgnored(repo, ix, wt, spec, ignored, o.ignoreMissing)) status = 1;
    }
    const apart = untracked.filter((p) => stager.outside(p));
    reportSparse(repo, apart);
    if (apart.length) status = 1;
    stager.files(untracked.filter((p) => !stager.outside(p)));
    if (chmod !== null && paths.length) stager.chmod(spec, chmod === "+x");
    if (stager.failed) status = chmod !== null ? 255 : 1;
  }
  fresh.finish();
  if ((o.refresh || !o.dryRun) && ix.changed) ix.writeTo(lock);
  return status;
}

/** Every argument has to select something, or at least exist. */
function checkMatches(ix: Index, spec: Pathspec, outside: (e: IndexEntry) => boolean, untracked: readonly BStr[], o: { exempt?: (it: PathspecItem) => boolean; missing?: boolean; beyond: Set<BStr> }): void {
  if (spec.empty) return;
  const used = new Set<number>();
  for (const p of untracked) spec.matches(p, p.endsWith("/"), used);
  const apart: IndexEntry[] = [];
  for (const e of ix.rowsFor(spec)) {
    if (outside(e)) apart.push(e);
    else if (!e.skipWorktree) spec.selects(e, used);
  }
  for (const it of spec.unused(used)) {
    if (it.exclude || it.implied) continue;
    if (apart.length) {
      const here = new Set<number>();
      const at = spec.items.indexOf(it);
      if (apart.some((e) => (spec.selects(e, here), here.has(at)))) {
        o.beyond.add(it.original);
        continue;
      }
    }
    if (o.exempt?.(it) || o.missing) continue;
    throw fatal(`pathspec '${it.original}' did not match any files`, "NOT_FOUND");
  }
}

/** With --update, arguments have to name tracked files. */
function unknownArguments(ix: Index, spec: Pathspec): PathspecItem[] {
  const used = new Set<number>();
  for (const e of ix.rowsFor(spec)) spec.selects(e, used);
  return spec.unused(used);
}

function complainIgnored(repo: Repository, ix: Index, wt: WorkTree, spec: Pathspec, list: BStr[], missing: boolean): boolean {
  const { ctx } = repo;
  if (missing) {
    const ignore = new Ignore(repo, { standard: true, index: () => ix });
    for (const it of spec.items) {
      if (!it.implied && !ix.has(it.match) && !ctx.fs.lstat(wt.abs(it.match)) && ignore.ignored(it.match, false)) list.push(it.match);
    }
  }
  if (!list.length) return false;
  ctx.err(`The following paths are ignored by one of your .gitignore files:\n${list.map((p) => p + "\n").join("")}`);
  ctx.because("PATH_IGNORED");
  advise(ctx, repo.config, "addIgnoredFile", "Use -f if you really want to add them.");
  return true;
}

function refresh(repo: Repository, ix: Index, wt: WorkTree, spec: Pathspec, verbose: boolean): number {
  const r = wt.refresh(ix, { paths: (p) => spec.matches(p) });
  reportRefresh(repo.ctx, ix, r, verbose ? "Unstaged changes after refreshing the index:" : null);
  const beyond = new Set<BStr>();
  const patterns = loadSparse(repo);
  const exempt = ({ original }: PathspecItem): boolean => patterns !== null && !patterns.includes(original) && !!beyond.add(original);
  checkMatches(ix, spec, (e) => e.skipWorktree, [], { exempt, beyond });
  reportSparse(repo, [...beyond]);
  return beyond.size ? 1 : 0;
}

/** Unmerged paths whose conflicts have all been worked through. */
function resolved(ix: Index, wt: WorkTree, spec: Pathspec): Set<BStr> {
  const done = new Set<BStr>();
  const open: BStr[] = [];
  for (const e of ix.rows) {
    if (e.stage === 0 || done.has(e.path) || open[open.length - 1] === e.path || !spec.selects(e)) continue;
    const st = wt.lstat(e.path);
    if (st && isReg(st.mode)) {
      const marker = conflictMarker(wt.converter().attributes, e.path);
      const text = bin(wt.readRaw(e.path, st));
      if (!text.slice(0, 8000).includes("\0") && text.split("\n").some((l) => marker.test(l + "\n"))) {
        open.push(e.path);
        continue;
      }
    }
    done.add(e.path);
  }
  if (open.length) throw fatal(`the following paths still have conflict markers:\n${open.map((p) => `\t${p}\n`).join("")}`);
  return done;
}
