import { diffLines, type Change, type XdiffOptions } from "../diff/xdiff.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode } from "../repository.js";
import { CommitQueue } from "../revision/graph.js";
import type { BStr } from "../util/bytes.js";
import { isBlob, type Versions } from "./history.js";
import { Guesser } from "./guess.js";
import { cutOut, findCopy, type Copy, type FinalText } from "./moves.js";
import { part, type Entry, type Origin } from "./origin.js";
import type { Texts } from "./text.js";

export interface BlameSettings {
  xdiff: XdiffOptions;
  /** Look for lines that moved inside the file (-M) and weigh more than this. */
  moves: number | null;
  /** The same for lines from other files, 1 to 3 times -C. */
  copies: { least: number; depth: number } | null;
  /** Where to look next: the parents, or the children with --reverse. */
  parents: (c: CommitNode) => readonly CommitNode[];
  reverse: boolean;
  ignored: ReadonlySet<Oid>;
}

/** Finds the commits that lines come from. */
export class Blamer {
  readonly stats = { patches: 0, commits: 0 };
  /** Lines whose origin is certain. */
  readonly done: Entry[] = [];

  constructor(
    private readonly text: FinalText,
    private readonly o: BlameSettings,
    readonly versions: Versions,
    readonly texts: Texts,
  ) {}

  /** Blame lines of `tip`. Yields entries when they are certain. */
  *run(tip: Origin, ranges: readonly { from: number; to: number }[]): Generator<Entry> {
    const { versions, texts, o } = this;
    tip.take(ranges.map((r) => ({ line: r.from, from: r.from, count: r.to - r.from, origin: tip, ignored: false, unblamable: false })));
    const queue = new CommitQueue(o.reverse ? (a, b) => a.date - b.date : undefined);
    const waiting = new Set<Oid>();
    const enqueue = (c: CommitNode): void => {
      if (waiting.has(c.oid)) return;
      waiting.add(c.oid);
      queue.push(c);
    };
    enqueue(tip.commit);
    for (let c = queue.pop(); c; c = queue.pop()) {
      waiting.delete(c.oid);
      for (const origin of versions.in(c)) {
        if (!origin.entries.length) continue;
        // A replaced commit can have itself for a parent.
        const parents = o.parents(c).filter((p) => p !== c && p.oid !== c.oid);
        const left = parents.length ? this.pass(origin, parents) : origin.entries;
        for (const p of parents) for (const v of versions.in(p)) if (v.entries.length) enqueue(p);
        origin.entries = [];
        if (left.length) origin.blamed = true;
        for (const e of left) {
          this.done.push(e);
          yield e;
        }
        texts.drop(origin);
      }
      versions.forget(c);
    }
  }

  /** Hand lines to the parents. Returns those that are new in `origin`. */
  private pass(origin: Origin, parents: readonly CommitNode[]): Entry[] {
    const { versions, o } = this;
    const found: (Origin | null)[] = parents.map(() => null);
    for (const find of [(p: CommitNode) => versions.at(p, origin.path), (p: CommitNode) => versions.renamed(origin, p)]) {
      for (const [i, p] of parents.entries()) {
        if (found[i]) continue;
        const v = find(p);
        if (!v) continue;
        if (v.oid === origin.oid) {
          v.take(origin.entries.map((e) => ({ ...e, origin: v })));
          this.texts.move(origin, v);
          return [];
        }
        if (!found.some((f) => f?.oid === v.oid)) found[i] = v;
      }
    }
    this.stats.commits++;
    let left = origin.entries;
    for (const v of found) {
      if (!v) continue;
      origin.previous ??= v;
      left = this.passSame(origin, v, left);
      if (!left.length) return left;
    }
    if (o.ignored.has(origin.commit.oid)) {
      for (const v of found) if (v) left = this.passGuessed(origin, v, left);
    }
    if (o.moves === null || !left.length) return left;
    const rest = new Unclaimed(this.text, left);
    rest.sift(o.moves);
    for (const v of found) if (v) this.passMoved(v, rest, o.moves);
    if (o.copies) {
      rest.sift(o.copies.least);
      for (const [i, p] of parents.entries()) this.passCopied(origin, p, found[i] ?? null, rest, o.copies);
    }
    return [...rest.light, ...rest.heavy];
  }

  private compare(a: readonly BStr[], b: readonly BStr[]): Change[] {
    this.stats.patches++;
    return diffLines(a, b, this.o.xdiff);
  }

  /** Lines that did not change. */
  private passSame(origin: Origin, parent: Origin, entries: readonly Entry[]): Entry[] {
    const changes = this.compare(this.texts.of(parent), this.texts.of(origin));
    const theirs: Entry[] = [];
    const left: Entry[] = [];
    let open = entries;
    // Entries start in order but can overlap.
    const upTo = (end: number, to: Entry[], shift: number | null): void => {
      let n = 0;
      const beyond: Entry[] = [];
      for (; n < open.length && open[n]!.from < end; n++) {
        const e = open[n]!;
        const count = Math.min(e.count, end - e.from);
        to.push(shift === null ? part(e, 0, count) : part(e, 0, count, parent, e.from + shift));
        if (count < e.count) beyond.push(part(e, count, e.count - count));
      }
      if (n) open = merged(beyond, open.slice(n));
    };
    let shift = 0;
    for (const c of changes) {
      upTo(c.b, theirs, shift);
      upTo(c.b + c.bLen, left, null);
      shift = c.a + c.aLen - c.b - c.bLen;
      if (!open.length) break;
    }
    upTo(Infinity, theirs, shift);
    parent.take(theirs);
    return left;
  }

  /** Lines of an ignored commit go to the lines they resemble most. */
  private passGuessed(origin: Origin, parent: Origin, entries: readonly Entry[]): Entry[] {
    const before = this.texts.of(parent);
    const after = this.texts.of(origin);
    const guesser = new Guesser(before, after);
    const origins = new Map<number, number>();
    for (const c of this.compare(before, after)) guesser.origins(c.a, c.aLen, c.b, c.bLen).forEach((from, i) => origins.set(c.b + i, from));
    const theirs: Entry[] = [];
    const left: Entry[] = [];
    for (const e of entries) {
      for (let at = e.from; at < e.from + e.count; ) {
        const from = origins.get(at) ?? -1;
        let n = 1;
        while (at + n < e.from + e.count && (origins.get(at + n) ?? -1) === (from < 0 ? -1 : from + n)) n++;
        if (from < 0) left.push({ ...part(e, at - e.from, n), unblamable: true });
        else theirs.push({ ...part(e, at - e.from, n, parent, from), ignored: true });
        at += n;
      }
    }
    parent.take(theirs);
    return left.sort((a, b) => a.from - b.from);
  }

  private passMoved(parent: Origin, rest: Unclaimed, least: number): void {
    const there = this.texts.of(parent);
    rest.chase(least, (open) => open.map((e) => findCopy(e, this.text, parent, there, this.o.xdiff, least)));
  }

  private passCopied(origin: Origin, parent: CommitNode, own: Origin | null, rest: Unclaimed, { least, depth }: { least: number; depth: number }): void {
    const { versions, texts } = this;
    const isNew = own === null || own.path !== origin.path;
    const wide = depth > 2 || (depth > 1 && isNew);
    let sources: Origin[] | null = null;
    rest.chase(least, (open) => {
      sources ??= (wide ? versions.all(parent) : versions.changes(origin.commit, parent))
        .filter((p) => isBlob(p.one.mode) && p.one.path !== own?.path)
        .map((p) => versions.make(parent, p.one.path, p.one.mode, p.one.oid));
      const best: (Copy | null)[] = open.map(() => null);
      for (const s of sources) {
        const there = texts.of(s);
        open.forEach((e, i) => (best[i] = findCopy(e, this.text, s, there, this.o.xdiff, least, best[i])));
      }
      return best;
    });
  }
}

/** Lines that may still turn out to be moved or copied, and those that weigh too little for that. */
class Unclaimed {
  light: Entry[] = [];

  constructor(
    private readonly text: FinalText,
    public heavy: Entry[],
  ) {}

  sift(least: number): void {
    const isHeavy = (e: Entry): boolean => this.text.weight(e.line, e.count) > least;
    const isLight = (e: Entry): boolean => !isHeavy(e);
    const all = merged(this.heavy, this.light.filter(isHeavy));
    this.light = [...all.filter(isLight), ...this.light.filter(isLight)];
    this.heavy = all.filter(isHeavy);
  }

  /** Look for copies, then again for what is left around them, until nothing more is found. */
  chase(least: number, search: (open: readonly Entry[]) => (Copy | null)[]): void {
    const left: Entry[] = [];
    for (let open = this.heavy; open.length; ) {
      const found = search(open);
      open = open.flatMap((e, i) => {
        const copy = found[i];
        if (!copy) {
          left.push(e);
          return [];
        }
        const cut = cutOut(e, copy);
        copy.source.take([cut.taken]);
        return cut.left;
      });
    }
    this.heavy = left;
    this.sift(least);
  }
}

/** Two lists as one, always continued with the entry that comes first in the file. */
function merged(a: readonly Entry[], b: readonly Entry[]): Entry[] {
  const out: Entry[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) out.push(a[i]!.from <= b[j]!.from ? a[i++]! : b[j++]!);
  return [...out, ...a.slice(i), ...b.slice(j)];
}

/** In the order of the text, entries that continue each other joined. */
export function joined(entries: readonly Entry[]): Entry[] {
  const out: Entry[] = [];
  for (const e of [...entries].sort((a, b) => a.line - b.line)) {
    const last = out[out.length - 1];
    if (last && last.origin === e.origin && last.line + last.count === e.line && last.from + last.count === e.from && last.ignored === e.ignored && last.unblamable === e.unblamable) last.count += e.count;
    else out.push({ ...e });
  }
  return out;
}
