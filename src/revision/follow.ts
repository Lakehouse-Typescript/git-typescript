import { diffTrees } from "../diff/compare.js";
import { diffcore } from "../diff/diffcore.js";
import type { DiffOptions } from "../diff/options.js";
import type { ShowContext } from "../diff/output.js";
import type { DiffPair } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { Pathspec } from "../worktree/pathspec.js";

/** Whether paths name one file that can be followed; an error when that was asked for. */
export function followable(repo: Repository, args: readonly BStr[], asked: boolean): boolean {
  const spec = Pathspec.parse(repo, args);
  if (spec.items.length !== 1) {
    if (asked) throw fatal("--follow requires exactly one pathspec", "INVALID_ARGUMENT");
    return false;
  }
  const it = spec.items[0]!;
  const magic = Object.entries({ glob: it.glob, icase: it.icase, attr: it.attrs.length > 0 }).filter(([, on]) => on);
  if (magic.length && asked) throw fatal(`pathspec magic not supported by --follow: ${magic.map(([m]) => `'${m}'`).join(", ")}`, "INVALID_ARGUMENT");
  return magic.length === 0;
}

/** Follows one file through history, also to the names it had before. */
export class FileFollower {
  /** Names in commits that were reached; only when parents of merges have their own. */
  private readonly names = new Map<Oid, Pathspec>();

  constructor(
    private readonly repo: Repository,
    private readonly opts: DiffOptions,
    private readonly cx: ShowContext,
  ) {}

  private get path(): BStr {
    return this.opts.pathspec!.items[0]!.match;
  }
  private get perParent(): boolean {
    return this.opts.follow === "merges";
  }

  /** Called for every commit before it is compared. */
  enter(commit: Oid): void {
    if (this.perParent) this.opts.pathspec = this.names.get(commit) ?? this.opts.pathspec;
  }

  /** Passes the name on to the parents. Returns whether it is the same in all of them, the last one aside. */
  leave(commit: Oid, parents: readonly Oid[]): boolean {
    if (!this.perParent) return true;
    const { opts, repo } = this;
    const spec = opts.pathspec;
    let steady = true;
    parents.forEach((p, i) => {
      if (parents.length > 1) {
        opts.pathspec = spec;
        this.compare(repo.node(p).tree, repo.node(commit).tree, 0);
        if (i < parents.length - 1 && opts.pathspec !== spec) steady = false;
      }
      this.names.set(p, opts.pathspec!);
    });
    return steady;
  }

  /** Changes to the file between two trees. Where it is new, its origin is looked for and followed from then on. */
  compare(from: Oid | null, to: Oid, score = this.opts.renameScore): DiffPair[] {
    const { repo, opts } = this;
    if (opts.relative !== null && !this.path.startsWith(opts.relative)) return [];
    const pairs = diffTrees(repo, from, to, opts);
    if (opts.reverse || pairs.length !== 1 || pairs[0]!.one.mode !== 0 || from === null) return pairs;
    const origin = this.origin(from, to, score);
    if (!origin) return pairs;
    opts.pathspec = Pathspec.exact(origin.one.path);
    return [origin];
  }

  private origin(from: Oid, to: Oid, score: number): DiffPair | null {
    const wide = this.opts.clone();
    wide.pathspec = null;
    wide.detectRename = "copy";
    wide.copiesHarder = true;
    wide.renameScore = score;
    wide.filter = wide.relative = wide.orderFile = wide.rotateTo = wide.skipTo = null;
    Object.assign(wide, { pickaxe: { ...wide.pickaxe, needle: null, touches: null, objects: [] } });
    const { path } = this;
    const pair = diffcore(diffTrees(this.repo, from, to, wide), wide, this.cx).find((p) => p.two.path === path && (p.status === "R" || p.status === "C"));
    if (!pair) return null;
    pair.source = { uses: pair.status === "C" ? 2 : 1 };
    return pair;
  }
}
