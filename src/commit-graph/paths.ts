import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { Pathspec, PathspecItem } from "../worktree/pathspec.js";
import { bloomKey, mayHold, type BloomKey, type BloomSettings } from "./bloom.js";
import { bloomChoice, type CommitGraph } from "./graph.js";

/** The part of a pattern that has to be in a changed path as it stands; null when nothing is certain. */
function certain(it: PathspecItem): BStr | null {
  if (it.exclude || it.icase) return null;
  const path = it.plain ? it.match : it.lead.slice(0, Math.max(0, it.lead.lastIndexOf("/")));
  const end = path.endsWith("/") ? path.length - 1 : path.length;
  return end > 0 ? path.slice(0, end) : null;
}

/** Hashes of each path and the directories it is in; null when something else can match as well. */
function keysOf(paths: Pathspec, version: number): BloomKey[][] | null {
  const keys: BloomKey[][] = [];
  for (const it of paths.items) {
    let path = certain(it);
    if (path === null) return null;
    const own: BloomKey[] = [];
    for (;;) {
      own.push(bloomKey(path, version));
      const up = path.lastIndexOf("/");
      if (up < 0) break;
      path = path.slice(0, up);
    }
    keys.push(own);
  }
  return keys;
}

/** Tells from the Bloom filters of a commit-graph which commits left some paths alone. */
export class ChangedPaths {
  private readonly counts = { filter_not_present: 0, maybe: 0, definitely_not: 0, false_positive: 0 };

  private constructor(
    private readonly graph: CommitGraph,
    private readonly settings: BloomSettings,
    private keys: BloomKey[][],
  ) {}

  /** Null when the filters cannot help. */
  static of(repo: Repository, paths: Pathspec): ChangedPaths | null {
    if (paths.empty) return null;
    const graph = repo.commitGraph;
    const settings = graph?.bloom;
    if (!graph || !settings) return null;
    const { version } = bloomChoice(repo);
    if (version > 0 && version !== settings.version) return null;
    const keys = keysOf(paths, settings.version);
    if (!keys) return null;
    const out = new ChangedPaths(graph, settings, keys);
    if (repo.ctx.trace.on) repo.ctx.onExit(() => repo.ctx.trace.dataJson("bloom", "statistics", { ...out.counts }));
    return out;
  }
  /** Look for other paths from now on. */
  aim(paths: Pathspec): void {
    this.keys = keysOf(paths, this.settings.version) ?? [];
  }

  /** Whether `c` left the paths as they are in its first parent: true is certain, false likely wrong, null unknown. */
  unchanged(c: CommitNode): boolean | null {
    const { counts, graph, settings } = this;
    const pos = graph.find(c.oid);
    let filter: Uint8Array | null = null;
    if (pos >= 0) {
      const { layer, row } = graph.layerOf(pos);
      filter = layer.filter(row);
    }
    if (!filter?.length) {
      counts.filter_not_present++;
      return null;
    }
    const f = filter;
    if (this.keys.some((own) => own.every((k) => mayHold(f, k, settings.hashes)))) {
      counts.maybe++;
      return false;
    }
    counts.definitely_not++;
    return true;
  }
  /** The filter said "maybe" of a commit that did nothing. */
  wasWrong(): void {
    this.counts.false_positive++;
  }
}
