import type { Oid } from "../objects/hash.js";
import { compareTreeEntries, encodeTree, MODE_FILE, MODE_TREE, type TreeEntry } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { COMBINE, type Combine } from "./combine.js";

/** A note for the object `key`. */
class Note {
  constructor(
    readonly key: Oid,
    public note: Oid,
  ) {}
}
/** A directory of the fan-out that was not read yet; `key` is the part of the names it stands for. */
class Folder {
  constructor(
    readonly key: BStr,
    readonly tree: Oid,
  ) {}
}
/** A place where names go apart, one slot for each hexadecimal digit. */
class Fork {
  readonly slots: (Fork | Note | Folder | undefined)[] = new Array<undefined>(16).fill(undefined);
}

const digit = (key: BStr, at: number): number => parseInt(key[at]!, 16);

/** Files on their way into a tree: names with an entry, or with what is in that directory. */
type Listing = Map<BStr, Omit<TreeEntry, "name"> | Listing>;

/** Notes can be read from any name that leads to a tree, such as "commits@{1}". */
export const notesTip = (repo: Repository, ref: BStr): Oid | null => repo.refs.oid(ref) ?? revisions(repo).find(ref, { quiet: true })?.oid ?? null;

/**
 * The notes under one ref. Names may be spread over directories of two digits each. Those are read when something in
 * them is asked for, and are written back as they were otherwise.
 */
export class NotesTree {
  private readonly root = new Fork();
  /** Other files among the notes. */
  private readonly others = new Map<BStr, Omit<TreeEntry, "name">>();
  /** What the ref pointed to when it was read. */
  readonly tip: Oid | null;
  /** Whether anything was changed. */
  dirty = false;

  constructor(
    readonly repo: Repository,
    readonly ref: BStr,
    tip: Oid | null = notesTip(repo, ref),
  ) {
    this.tip = tip;
    if (tip === null) return;
    const tree = repo.peelTo(tip, "tree");
    if (tree === null) throw fatal(`Failed to read notes tree referenced by ${ref} (${tip})`, "OBJECT_TYPE_MISMATCH");
    this.open(new Folder("", tree), this.root, 0);
  }

  /** Put what is in a directory in the place where the directory was. */
  private open(folder: Folder, fork: Fork, depth: number): void {
    const { hexsz } = this.repo.algo;
    const rest = hexsz - folder.key.length;
    for (const { name, mode, oid } of this.repo.tree(folder.tree)) {
      const hex = /^[0-9a-fA-F]+$/.test(name) ? folder.key + name.toLowerCase() : null;
      if (hex !== null && name.length === rest && (mode & 0o170000) === (MODE_FILE & 0o170000)) this.insert(new Note(hex, oid), fork, depth, COMBINE.concatenate);
      else if (hex !== null && name.length === 2 && rest > 2 && mode === MODE_TREE) this.insert(new Folder(hex, oid), fork, depth, COMBINE.concatenate);
      else this.others.set(folder.key.replace(/../g, "$&/") + name, { mode, oid });
    }
  }

  private insert(entry: Note | Folder, fork: Fork, depth: number, combine: Combine): void {
    for (;;) {
      const i = digit(entry.key, depth);
      const have = fork.slots[i];
      if (have instanceof Fork) {
        fork = have;
        depth++;
      } else if (have === undefined) {
        fork.slots[i] = entry;
        return;
      } else if (have instanceof Folder && entry.key.startsWith(have.key)) {
        fork.slots[i] = undefined;
        this.open(have, fork, depth);
      } else if (entry instanceof Folder && have.key.startsWith(entry.key)) {
        this.open(entry, fork, depth);
        return;
      } else if (entry instanceof Note && have instanceof Note && have.key === entry.key) {
        const now = have.note === entry.note ? have.note : combine(this.repo, have.note, entry.note);
        if (now === null) this.remove(entry.key);
        else have.note = now;
        return;
      } else {
        const next = new Fork();
        next.slots[digit(have.key, depth + 1)] = have;
        fork.slots[i] = next;
      }
    }
  }

  /** The way to a note: all forks, with the slot taken in each. */
  private way(oid: Oid): { fork: Fork; slot: number }[] | null {
    const way: { fork: Fork; slot: number }[] = [];
    let fork = this.root;
    for (;;) {
      const slot = digit(oid, way.length);
      const at = fork.slots[slot];
      if (at instanceof Folder && oid.startsWith(at.key)) {
        fork.slots[slot] = undefined;
        this.open(at, fork, way.length);
        continue;
      }
      way.push({ fork, slot });
      if (at instanceof Fork) fork = at;
      else return at instanceof Note && at.key === oid ? way : null;
    }
  }

  /** The object holding the note for `oid`. */
  find(oid: Oid): Oid | null {
    const last = this.way(oid)?.at(-1);
    return last ? (last.fork.slots[last.slot] as Note).note : null;
  }

  text(oid: Oid): BStr | null {
    const note = this.find(oid);
    if (note === null) return null;
    const o = this.repo.odb.tryRead(note);
    return o?.type === "blob" && o.data.length ? bin(o.data) : null;
  }

  set(oid: Oid, note: Oid, combine: Combine = COMBINE.overwrite): void {
    this.dirty = true;
    this.insert(new Note(oid, note), this.root, 0, combine);
  }

  /** False when there was no note. */
  remove(oid: Oid): boolean {
    const way = this.way(oid);
    if (!way) return false;
    this.dirty = true;
    const last = way.pop()!;
    last.fork.slots[last.slot] = undefined;
    // A note left alone in its fork moves up.
    let { fork } = last;
    for (let up = way.pop(); up; up = way.pop()) {
      const left = fork.slots.filter((s) => s !== undefined);
      if (left.length > 1 || !(left[0] === undefined || left[0] instanceof Note)) break;
      up.fork.slots[up.slot] = left[0];
      ({ fork } = up);
    }
    return true;
  }

  /** All notes, by the names of their objects. */
  *entries(): Generator<{ oid: Oid; note: Oid }> {
    for (const { at } of this.visit(this.root, 0, 0, true)) if (at instanceof Note) yield { oid: at.key, note: at.note };
  }

  /**
   * Go through everything in order. `fanout` is the number of directories above a note: another level is made where the
   * names go apart at each of the sixteen digits. Folders are opened when they are deeper than that, or on request.
   */
  private *visit(fork: Fork, depth: number, fanout: number, open: boolean): Generator<{ at: Note | Folder; fanout: number }> {
    if (depth === 2 * fanout && fork.slots.every((s) => s instanceof Fork || s instanceof Folder)) fanout++;
    for (let i = 0; i < 16; i++) {
      let at = fork.slots[i];
      while (at instanceof Folder && (open || depth >= 2 * fanout)) {
        fork.slots[i] = undefined;
        this.open(at, fork, depth);
        at = fork.slots[i];
      }
      if (at instanceof Fork) yield* this.visit(at, depth + 1, fanout, open);
      else if (at) yield { at, fanout };
    }
  }

  /** Store the notes; returns the tree. */
  write(): Oid {
    const top: Listing = new Map();
    const place = (path: BStr, entry: Omit<TreeEntry, "name">): void => {
      const parts = path.split("/");
      const name = parts.pop()!;
      let dir = top;
      for (const p of parts) {
        const next = dir.get(p);
        if (next instanceof Map) dir = next;
        else {
          const made: Listing = new Map();
          dir.set(p, made);
          dir = made;
        }
      }
      dir.set(name, entry);
    };
    const split = (key: BStr, levels: number): BStr => key.slice(0, 2 * levels).replace(/../g, "$&/") + key.slice(2 * levels);
    const list: [BStr, Omit<TreeEntry, "name">][] = [];
    for (const { at, fanout } of this.visit(this.root, 0, 0, false)) {
      if (at instanceof Note) list.push([split(at.key, fanout), { mode: MODE_FILE, oid: at.note }]);
      else list.push([split(at.key, at.key.length / 2 - 1), { mode: MODE_TREE, oid: at.tree }]);
    }
    for (const [path, entry] of this.others) place(path, entry);
    for (const [path, entry] of list) place(path, entry);
    return this.store(top);
  }

  private store(dir: Listing): Oid {
    const entries = [...dir].map(([name, e]): TreeEntry => (e instanceof Map ? { name, mode: MODE_TREE, oid: this.store(e) } : { name, ...e }));
    return this.repo.odb.write("tree", encodeTree(entries.sort(compareTreeEntries)));
  }
}
