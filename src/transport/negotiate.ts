import type { Config } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import { fatal } from "../util/errors.js";

/** Chooses which commits to tell a server about, so that it can work out what we lack. */
export interface Negotiator {
  /** A ref of the server names this commit. All of these come before the tips. */
  advertised(c: CommitNode): void;
  /** Our history starts here. */
  tip(c: CommitNode): void;
  /** Next commit worth mentioning; null when nothing more would help. */
  next(): Oid | null;
  /** The server has it too. Tells whether that was clear before. */
  acknowledged(c: CommitNode): boolean;
  /** It is mentioned by other means, and so is everything below it. */
  covered(c: CommitNode): void;
}

export type NegotiationAlgorithm = "consecutive" | "skipping" | "noop";

export function negotiationAlgorithm(config: Config): NegotiationAlgorithm {
  const standard = config.bool("feature.experimental") ? "skipping" : "consecutive";
  const v = config.get("fetch.negotiationalgorithm");
  switch (v?.toLowerCase()) {
    case undefined:
    case "default": return standard;
    case "consecutive":
    case "skipping":
    case "noop": return v!.toLowerCase() as NegotiationAlgorithm;
    default: throw fatal(`unknown fetch negotiation algorithm '${v}'`, "CONFIG_INVALID");
  }
}

export function createNegotiator(repo: Repository, algorithm: NegotiationAlgorithm): Negotiator {
  if (algorithm === "noop") return { advertised() {}, tip() {}, next: () => null, acknowledged: () => false, covered() {} };
  return new Walk(repo, algorithm === "skipping");
}

interface Visit {
  node: CommitNode;
  /** Both sides have it, and so everything below it. */
  common: boolean;
  /** Worth one mention although it is known to be common. */
  advertised: boolean;
  waiting: boolean;
  /** When skipping: how many commits the last jump left out, and how many of the present one remain. */
  jump: number;
  left: number;
}

/** Walks from our tips back in time and leaves out what lies below commits known to be common. */
class Walk implements Negotiator {
  private readonly visits = new Map<Oid, Visit>();
  private readonly queue = new CommitQueue();
  /** Commits in the queue that are not known to be common. */
  private open = 0;

  constructor(
    private readonly repo: Repository,
    private readonly skipping: boolean,
  ) {}

  private enqueue(node: CommitNode, common: boolean): Visit {
    const v: Visit = { node, common, advertised: false, waiting: true, jump: 0, left: 0 };
    this.visits.set(node.oid, v);
    this.queue.push(node);
    if (!common) this.open++;
    return v;
  }

  advertised(c: CommitNode): void {
    if (this.visits.has(c.oid)) return;
    this.enqueue(c, false).advertised = true;
    this.parentsCommon(c);
  }

  tip(c: CommitNode): void {
    if (!this.visits.has(c.oid)) this.enqueue(c, false);
  }

  covered(c: CommitNode): void {
    this.markCommon(c);
  }

  acknowledged(c: CommitNode): boolean {
    const before = this.visits.get(c.oid)?.common ?? false;
    this.markCommon(c);
    return before;
  }

  private parentsCommon(c: CommitNode): void {
    for (const p of c.parents) {
      const n = this.repo.tryNode(p);
      if (n) this.markCommon(n);
    }
  }

  /** Go on from a common commit. Our refs on the way are cheap to mention, and tell the server a lot. */
  private passOn(c: CommitNode): void {
    for (const p of c.parents) {
      const n = this.repo.tryNode(p);
      if (!n) continue;
      const v = this.visits.get(p);
      if (this.skipping || !v?.waiting) this.markCommon(n);
      else if (!v.common && !v.advertised) {
        v.advertised = true;
        this.parentsCommon(n);
      }
    }
  }

  /** Commits still waiting pass the mark on when their turn comes. */
  private markCommon(from: CommitNode): void {
    const todo = [from];
    for (let c = todo.pop(); c; c = todo.pop()) {
      let v = this.visits.get(c.oid);
      // Ancestors of an advertised commit have the mark already, and it is still to be mentioned.
      if (v?.common || v?.advertised) continue;
      if (!v) v = this.enqueue(c, true);
      else {
        v.common = true;
        if (v.waiting) this.open--;
      }
      if (v.waiting) continue;
      for (const p of c.parents) {
        const n = this.repo.tryNode(p);
        if (n) todo.push(n);
      }
    }
  }

  next(): Oid | null {
    while (this.open > 0) {
      const c = this.queue.pop();
      if (!c) return null;
      const v = this.visits.get(c.oid)!;
      v.waiting = false;
      if (v.common) {
        this.passOn(c);
        continue;
      }
      this.open--;
      if (v.advertised) {
        this.parentsCommon(c);
        return c.oid;
      }
      const mention = this.skipping ? this.leap(v) : this.step(c);
      if (mention) return c.oid;
    }
    return null;
  }

  private step(c: CommitNode): boolean {
    for (const p of c.parents) {
      const n = this.repo.tryNode(p);
      if (n) this.tip(n);
    }
    return true;
  }

  /** Go on to the parents; the distance between commits mentioned grows by half each time. */
  private leap(v: Visit): boolean {
    const jump = v.left > 0 ? v.jump : Math.floor((v.jump * 3) / 2) + 1;
    const left = v.left > 0 ? v.left - 1 : jump;
    let further = false;
    for (const p of v.node.parents) {
      const n = this.repo.tryNode(p);
      if (!n) continue;
      const old = this.visits.get(p);
      if (old && !old.waiting) continue;
      further = true;
      if (old?.common || old?.advertised) continue;
      const to = old ?? this.enqueue(n, false);
      // Where two lines meet, the longer jump wins.
      if (jump > to.jump || (jump === to.jump && left < to.left)) {
        to.jump = jump;
        to.left = left;
      }
    }
    return v.left === 0 || !further;
  }
}
