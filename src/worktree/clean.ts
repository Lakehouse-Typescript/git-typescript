import type { Index } from "../index/index.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { strerror } from "../util/errors.js";
import { quotePath } from "../util/quote.js";
import { Ignore, ignorePattern, type IgnorePattern } from "./ignore.js";
import type { Pathspec } from "./pathspec.js";
import { isOverFile, listUntracked, Walker } from "./untracked.js";

/** Finding and deleting files that are not tracked. */

export interface CleanRequest {
  /** Whole directories too. */
  dirs?: boolean;
  /** Ignored files: kept, deleted like others, or the only ones to go. */
  ignored?: "keep" | "too" | "only";
  /** More ignore patterns. */
  exclude?: readonly BStr[];
  /** Other repositories too. */
  repositories?: boolean;
  spec?: Pathspec | null;
  /** Files that may go; all others stay. */
  only?: ReadonlySet<BStr>;
}

/** Ignore patterns that somebody typed. */
export const patterns = (list: readonly BStr[]): IgnorePattern[] => list.map((p, i) => ignorePattern(p, "", "", i + 1)).filter((p) => p !== null);

/** Paths to delete, directories with a trailing slash. */
export function findCleanable(repo: Repository, ix: Index, r: CleanRequest): BStr[] {
  const spec = r.spec && !r.spec.empty ? r.spec : null;
  const ignored = r.ignored ?? "keep";
  const ignore = new Ignore(repo, { standard: ignored !== "too", extra: patterns(r.exclude ?? []), index: () => ix });
  const only = ignored === "only";
  const stays = (top: BStr, path: BStr): boolean => {
    if (r.only) return !path.endsWith("/") && !r.only.has(path);
    return spec?.byAttribute === true && !spec.matchesWithin(top, path);
  };
  const o = { collapse: true, ...(only ? {} : { emptyDirs: r.dirs ?? false }), ignored: only ? ("traditional" as const) : ("no" as const), onlyIgnored: only, ignore, pathspec: spec, overFiles: true };
  const found = listUntracked(repo, ix, o);
  const walker = new Walker(repo, ix, o);
  const out: BStr[] = [];

  /** The parts of a directory that can go; whether that is all of it. */
  const parts = (dir: BStr, top = dir.slice(0, -1)): { all: boolean; list: BStr[] } => {
    const list: BStr[] = [];
    let all = true;
    for (const { path, dir: isDir } of walker.list(dir)) {
      if (ignore.ignored(path, isDir) || stays(top, isDir ? path + "/" : path)) all = false;
      else if (!isDir) list.push(path);
      else if (walker.isRepository(path)) {
        if (r.repositories) list.push(path + "/");
      } else {
        const p = parts(path + "/", top);
        if (p.all) list.push(path + "/");
        else {
          all = false;
          list.push(...p.list);
        }
      }
    }
    return { all, list };
  };

  for (const path of only ? found.ignored : found.untracked) {
    if (!path.endsWith("/")) {
      if (!r.only || r.only.has(path)) out.push(path);
      continue;
    }
    if (!r.dirs || (!r.repositories && walker.isRepository(path.slice(0, -1)))) continue;
    const p = only ? null : parts(path);
    if (!p || p.all) {
      if (!isOverFile(ix, path)) out.push(path);
    }
    else out.push(...p.list);
  }
  return out.sort((a, b) => (a < b ? -1 : 1));
}

/** Deletes what `findCleanable` found and tells about it. */
export class Cleaner {
  failed = false;
  private readonly quoteHigh: boolean;
  private readonly here: BStr;

  constructor(
    private readonly repo: Repository,
    private readonly o: { dryRun?: boolean; quiet?: boolean; repositories?: boolean } = {},
  ) {
    this.quoteHigh = repo.config.bool("core.quotepath", true);
    this.here = repo.prefix.slice(0, -1);
  }

  /** How a path is shown to the user. */
  shown(path: BStr): BStr {
    return quotePath(this.repo.relPath(path), this.quoteHigh);
  }

  remove(path: BStr): void {
    const gone = path.endsWith("/") ? this.directory(path, path, this.repo.relPath(path)) : this.file(path, this.repo.relPath(path));
    if (gone) this.say("Removing", "Would remove", this.repo.relPath(path));
  }

  private say(done: string, planned: string, shown: BStr): void {
    if (!this.o.quiet) this.repo.ctx.out(`${this.o.dryRun ? planned : done} ${quotePath(shown, this.quoteHigh)}\n`);
  }

  private attempt(shown: BStr, act: () => void): boolean {
    if (this.o.dryRun) return true;
    try {
      act();
      return true;
    } catch (e) {
      this.repo.ctx.warning(`failed to remove ${quotePath(shown, this.quoteHigh)}: ${strerror(e)}`);
      this.failed = true;
      return false;
    }
  }

  private file(path: BStr, shown: BStr): boolean {
    return this.attempt(shown, () => this.repo.ctx.fs.unlink(this.repo.abs(path)));
  }

  /** Delete a directory with all it holds. What went is only listed when something stays. */
  private directory(path: BStr, top: BStr, shownTop: BStr): boolean {
    const { repo, o } = this;
    const { fs } = repo.ctx;
    const dir = path.replace(/\/$/, "");
    const shown = shownTop + path.slice(top.length);
    if (!o.repositories && new Walker(repo, repo.readIndex(), {}).isRepository(dir)) {
      this.say("Skipping repository", "Would skip repository", shown.replace(/\/$/, ""));
      return false;
    }
    const gone: BStr[] = [];
    let whole = true;
    let entries: ReturnType<typeof fs.readdir> = [];
    try {
      entries = fs.readdir(repo.abs(dir));
    } catch {
      // Deleting it tells what is wrong.
    }
    for (const e of entries) {
      const below = `${dir}/${e.name}`;
      const name = shownTop + below.slice(top.length);
      if (e.kind === "dir" ? this.directory(below, top, shownTop) : this.file(below, name)) gone.push(name);
      else whole = false;
    }
    if (whole && dir !== "" && (dir === this.here || repo.abs(dir) === repo.ctx.startDir)) {
      repo.ctx.out(`${o.dryRun ? "Would refuse" : "Refusing"} to remove current working directory\n`);
      whole = false;
    } else if (whole) whole = this.attempt(shown, () => fs.rmdir(repo.abs(dir)));
    if (!whole) for (const name of gone) this.say("Removing", "Would remove", name);
    return whole;
  }
}
