import { badVariable, missingValue } from "../config/config.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import { modeType } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { parseExpiry } from "../util/date.js";
import { GitError } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import { listWorktrees } from "../worktree/linked.js";
import type { ReflogEntry } from "./backend.js";

const DAY = 86400;

export interface EditOptions {
  /** Let each entry start where the one kept before it ended. */
  rewrite?: boolean;
  /** Move the ref to the newest entry that stays. */
  updateRef?: boolean;
  dryRun?: boolean;
  verbose?: boolean;
}

/** Drop entries from the log of a ref. `prune` sees them oldest first. */
export function pruneReflog(repo: Repository, ref: BStr, prune: (e: ReflogEntry) => boolean, o: EditOptions): void {
  const symbolic = repo.refs.symref(ref) !== null;
  // Logs in files get their old values first; in tables only what stays is changed, and the oldest entry not at all.
  const inFiles = repo.refs.backend.format === "files";
  repo.refs.editReflog(ref, (all) => {
    const kept: ReflogEntry[] = [];
    let last: Oid | null = null;
    for (let e of all) {
      if (o.rewrite && inFiles) e = { ...e, old: last ?? repo.algo.nullOid };
      const goes = prune(e);
      if (o.verbose) repo.ctx.out(`${goes ? (o.dryRun ? "would prune" : "prune") : "keep"} ${e.message}\n`);
      if (goes) continue;
      if (o.rewrite && last !== null) e = { ...e, old: last };
      kept.push(e);
      last = e.new;
    }
    if (o.dryRun) return undefined;
    if (o.updateRef && !symbolic && last !== null && !isNullOid(last)) return { entries: kept, value: last };
    return { entries: kept };
  });
}

export interface ExpireOptions extends EditOptions {
  /** Prune what is older than this; the configuration decides when missing. */
  before?: number;
  /** The same for entries about commits that the ref no longer leads to. */
  unreachableBefore?: number;
  /** Prune entries about objects that are incomplete. */
  staleFix?: boolean;
}

interface Policy {
  before: number;
  unreachableBefore: number;
}

/** Prunes old reflog entries. */
export class ReflogExpirer {
  private readonly rules: { pattern: BStr; before?: number; unreachableBefore?: number }[] = [];
  private readonly usual: Policy;
  private readonly whole = new Map<Oid, boolean>();
  private tips: Oid[] | null = null;
  private trusted: Reach | null = null;
  constructor(
    private readonly repo: Repository,
    private readonly o: ExpireOptions,
  ) {
    // These ages count from the real time, whatever tests say it is.
    const now = Math.floor(repo.ctx.platform.now() / 1000);
    this.usual = { before: now - 90 * DAY, unreachableBefore: now - 30 * DAY };
    for (const e of repo.config.entries) {
      const m = /^gc\.(?:([^]*)\.)?reflogexpire(unreachable)?$/.exec(e.key);
      if (!m) continue;
      if (e.value === null) throw missingValue(e);
      const time = parseExpiry(e.value, repo.ctx.clock);
      if (time === null) throw badVariable(e, `'${e.value}' for '${e.key}' is not a valid timestamp`);
      const which = m[2] ? "unreachableBefore" : "before";
      if (m[1] === undefined) {
        this.usual[which] = time;
        continue;
      }
      let rule = this.rules.find((r) => r.pattern === m[1]);
      if (!rule) this.rules.push((rule = { pattern: m[1] }));
      rule[which] = time;
    }
  }

  private policy(ref: BStr): Policy {
    const { before, unreachableBefore } = this.o;
    let found: Policy = this.usual;
    const rule = this.rules.find((r) => wildmatch(r.pattern, ref));
    // Stashes live in the log alone.
    if (rule || ref === "refs/stash") found = { before: rule?.before ?? 0, unreachableBefore: rule?.unreachableBefore ?? 0 };
    return { before: before ?? found.before, unreachableBefore: unreachableBefore ?? found.unreachableBefore };
  }

  /** Counts entries that are old enough to go if nothing leads to them any more, up to `most`. */
  countOld(ref: BStr, most: number): number {
    const p = this.policy(ref);
    const limit = Math.max(p.before, p.unreachableBefore);
    let n = 0;
    for (const e of this.repo.refs.reflog(ref)) {
      if (e.time < limit) n++;
      if (n >= most) break;
    }
    return n;
  }

  expire(ref: BStr): void {
    const p = this.policy(ref);
    let reach: Reach | null = null;
    pruneReflog(this.repo, ref, (e) => {
      if (e.time < p.before) return true;
      if (this.o.staleFix && !(this.complete(e.old) && this.complete(e.new))) return true;
      if (e.time >= p.unreachableBefore) return false;
      reach ??= this.reachOf(ref);
      return !reach.has(e.old) || !reach.has(e.new);
    }, this.o);
  }

  /** HEAD moves between branches: everything that any ref leads to counts as reachable there. */
  private reachOf(ref: BStr): Reach {
    if (!/(^|\/)HEAD$/.test(ref) || /^refs\//.test(ref)) {
      const tip = this.repo.refs.oid(ref);
      return new Reach(this.repo, tip === null ? [] : [tip]);
    }
    return new Reach(this.repo, this.allTips());
  }
  private allTips(): Oid[] {
    return (this.tips ??= this.repo.refs.list("").map((r) => r.oid!));
  }

  /** Everything the commit leads to is there. What refs and the HEADs of work trees lead to is taken to be. */
  private complete(oid: Oid): boolean {
    if (isNullOid(oid)) return true;
    const commit = commitOf(this.repo, oid);
    if (commit === null) return false;
    const known = this.whole.get(commit);
    if (known !== undefined) return known;
    this.trusted ??= new Reach(this.repo, [...this.allTips(), ...listWorktrees(this.repo).flatMap((w) => w.head ?? [])]);
    if (this.trusted.has(commit)) return true;
    // Post-order over commits, so that one missing object marks everything built on it.
    const stack: { oid: Oid; parents: Oid[]; at: number; ok: boolean }[] = [];
    const enter = (c: Oid): void => {
      const node = this.repo.tryNode(c);
      stack.push({ oid: c, parents: node ? [...node.parents] : [], at: 0, ok: node !== null && this.treeComplete(node.tree) });
    };
    enter(commit);
    for (;;) {
      const top = stack[stack.length - 1]!;
      if (top.ok && top.at < top.parents.length) {
        const parent = top.parents[top.at++]!;
        const v = this.whole.get(parent);
        if (v === undefined) enter(parent);
        else top.ok = v;
        continue;
      }
      this.whole.set(top.oid, top.ok);
      stack.pop();
      if (!stack.length) return top.ok;
      if (!top.ok) stack[stack.length - 1]!.ok = false;
    }
  }

  private treeComplete(oid: Oid): boolean {
    let ok = this.whole.get(oid);
    if (ok !== undefined) return ok;
    ok = oid === this.repo.algo.emptyTree || this.repo.odb.typeOf(oid) === "tree";
    if (ok) {
      for (const e of this.repo.tree(oid)) {
        const type = modeType(e.mode);
        if (type === "commit") continue;
        if (type === "tree" ? !this.treeComplete(e.oid) : !this.repo.odb.has(e.oid)) {
          ok = false;
          break;
        }
      }
    }
    this.whole.set(oid, ok);
    return ok;
  }
}

/** The commit an entry is about; null when it is about something else or gone. */
function commitOf(repo: Repository, oid: Oid): Oid | null {
  try {
    const commit = repo.peelTo(oid, "commit");
    return commit !== null && repo.tryNode(commit) ? commit : null;
  } catch (e) {
    if (e instanceof GitError) return null;
    throw e;
  }
}

/** Answers what some commits lead to, walking no further than needed. */
class Reach {
  private readonly seen = new Set<Oid>();
  private readonly queue = new CommitQueue();
  private readonly none: boolean;
  constructor(
    private readonly repo: Repository,
    tips: readonly Oid[],
  ) {
    for (const t of tips) this.push(repo.peelTo(t, "commit"));
    this.none = this.seen.size === 0;
  }

  private push(oid: Oid | null): void {
    if (oid === null || this.seen.has(oid)) return;
    const node = this.repo.tryNode(oid);
    if (!node) return;
    this.seen.add(oid);
    this.queue.push(node);
  }

  has(oid: Oid): boolean {
    if (this.none) return false;
    if (isNullOid(oid)) return true;
    const commit = commitOf(this.repo, oid);
    // Nothing can be said about what is not a commit or gone.
    if (commit === null) return true;
    while (!this.seen.has(commit)) {
      const next = this.queue.pop();
      if (!next) return false;
      for (const p of next.parents) this.push(p);
    }
    return true;
  }
}
