import { packBits, readEwah, unpackBits, writeEwah, ewahSize, type Ewah } from "../bitmap/ewah.js";
import { Bits } from "../bitmap/bits.js";
import type { HashAlgo, Oid } from "../objects/hash.js";
import { bin, ByteWriter, toHex, u32, type BStr } from "../util/bytes.js";
import type { StatData } from "./entry.js";

/** What git remembers about untracked files, so that unchanged directories need not be read again. */

const FIELDS = ["ctimeSec", "ctimeNsec", "mtimeSec", "mtimeNsec", "dev", "ino", "uid", "gid", "size"] as const;

export const noStat = (): StatData => ({ ctimeSec: 0, ctimeNsec: 0, mtimeSec: 0, mtimeNsec: 0, dev: 0, ino: 0, uid: 0, gid: 0, size: 0 });

/** The state of a file with ignore patterns. */
export interface RuleFile {
  stat: StatData;
  /** null when there is none. */
  oid: Oid | null;
}

export class CachedDir {
  /** Untracked files here, and directories shown as a whole with a slash. */
  untracked: BStr[] = [];
  dirs = new Map<BStr, CachedDir>();
  stat = noStat();
  /** The ignore file here, once some path had to be checked against it. */
  rules: Oid | null = null;
  valid = false;
  /** Reading stopped at the first find, since the directory is only shown as a whole. */
  checkOnly = false;

  constructor(readonly name: BStr) {}

  forget(): void {
    this.valid = false;
    this.untracked = [];
  }
  forgetAll(): void {
    this.forget();
    for (const d of this.dirs.values()) d.forgetAll();
  }
}

/** Directories without tracked files are shown as a whole, and empty ones not at all. */
export const COLLAPSED = 6;

export class UntrackedCache {
  exclude: RuleFile = { stat: noStat(), oid: null };
  excludesFile: RuleFile = { stat: noStat(), oid: null };
  ruleName: BStr = ".gitignore";
  root: CachedDir | null = null;
  /** Something may have changed unnoticed since this was last checked. */
  doubtful = false;
  /** What was compared with the disk since this was read. */
  readonly checked = new Set<CachedDir | RuleFile>();

  constructor(
    /** Where the cache may be used, as a line of text for each place. */
    readonly places: BStr[],
    readonly flags: number,
  ) {}

  /**
   * Before writing: what changed within the timestamp of the index may have changed again since,
   * which the newer timestamp would hide, so it is only kept when it was checked.
   */
  forgetRecent(isRecent: (s: StatData) => boolean): void {
    for (const f of [this.exclude, this.excludesFile]) if (!this.checked.has(f) && isRecent(f.stat)) f.stat = noStat();
    const visit = (d: CachedDir): void => {
      if (d.valid && !this.checked.has(d) && isRecent(d.stat)) d.forget();
      for (const x of d.dirs.values()) visit(x);
    };
    if (this.root) visit(this.root);
  }

  /**
   * A path became tracked, or is no longer: look again at the directories above it.
   * With `below`, also in the directory it may name.
   */
  forget(path: BStr, below = false): void {
    let dir: CachedDir | undefined = this.root ?? undefined;
    for (let from = 0; dir; ) {
      dir.forget();
      const slash = path.indexOf("/", from);
      if (slash < 0) {
        if (below) dir.dirs.get(path.slice(from))?.forgetAll();
        return;
      }
      dir = dir.dirs.get(path.slice(from, slash));
      from = slash + 1;
    }
  }

  encode(rawsz: number): Uint8Array {
    if (this.doubtful) this.root?.forgetAll();
    const w = new ByteWriter();
    const places = this.places.map((p) => p + "\0").join("");
    w.varint(places.length);
    w.str(places);
    for (const f of [this.exclude, this.excludesFile]) writeStat(w, f.stat);
    w.u32(this.flags);
    for (const f of [this.exclude, this.excludesFile]) w.hex(f.oid ?? "0".repeat(rawsz * 2));
    w.str(this.ruleName + "\0");
    if (!this.root) return w.byte(0).done();

    const all: CachedDir[] = [];
    const blocks = new ByteWriter();
    const visit = (d: CachedDir): void => {
      all.push(d);
      const dirs = [...d.dirs.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
      blocks.varint(d.untracked.length);
      blocks.varint(dirs.length);
      blocks.str(d.name + "\0");
      for (const n of d.untracked) blocks.str(n + "\0");
      dirs.forEach(visit);
    };
    visit(this.root);
    w.varint(all.length);
    w.bytes(blocks.done());
    const bits = (has: (d: CachedDir) => boolean): Ewah => {
      const b = new Bits();
      let size = 0;
      all.forEach((d, i) => {
        if (!has(d)) return;
        b.set(i);
        size = i + 1;
      });
      return { ...packBits(b), bits: size };
    };
    for (const e of [bits((d) => d.valid), bits((d) => d.checkOnly), bits((d) => d.rules !== null)]) {
      const out = new Uint8Array(ewahSize(e));
      writeEwah(e, out, 0);
      w.bytes(out);
    }
    for (const d of all) if (d.valid) writeStat(w, d.stat);
    for (const d of all) if (d.rules !== null) w.hex(d.rules);
    return w.byte(0).done();
  }

  /** Whether encoded data is for this place. */
  static fits(b: Uint8Array, algo: HashAlgo, place: BStr): boolean {
    try {
      return new Reader(b, algo).places().includes(place);
    } catch {
      return false;
    }
  }
  /** null when the data makes no sense; it can always be collected again. */
  static decode(b: Uint8Array, algo: HashAlgo): UntrackedCache | null {
    try {
      return new Reader(b, algo).cache();
    } catch {
      return null;
    }
  }
}

function writeStat(w: ByteWriter, st: StatData): void {
  for (const f of FIELDS) w.u32(st[f]);
}

class Reader {
  private at = 0;
  constructor(
    private readonly b: Uint8Array,
    private readonly algo: HashAlgo,
  ) {}

  private take(n: number): number {
    const at = this.at;
    if (at + n > this.b.length) throw new RangeError();
    this.at += n;
    return at;
  }
  private varint(): number {
    let c = this.b[this.take(1)]!;
    let n = c & 0x7f;
    while (c & 0x80) {
      c = this.b[this.take(1)]!;
      n = (n + 1) * 128 + (c & 0x7f);
    }
    return n;
  }
  private text(): BStr {
    const end = this.b.indexOf(0, this.at);
    if (end < 0) throw new RangeError();
    return bin(this.b, this.take(end + 1 - this.at), end);
  }
  private stat(): StatData {
    const st = noStat();
    for (const f of FIELDS) st[f] = u32(this.b, this.take(4));
    return st;
  }
  private oid(): Oid | null {
    const oid = toHex(this.b, this.take(this.algo.rawsz), this.at);
    return oid === this.algo.nullOid ? null : oid;
  }
  private bits(): Bits {
    const { ewah, next } = readEwah(this.b, this.at, this.b.length, this.b.length * 64);
    this.at = next;
    return unpackBits(ewah);
  }

  places(): BStr[] {
    const size = this.varint();
    const from = this.take(size);
    return bin(this.b, from, this.at).split("\0").slice(0, -1);
  }
  cache(): UntrackedCache {
    const places = this.places();
    const stats = [this.stat(), this.stat()] as const;
    const c = new UntrackedCache(places, u32(this.b, this.take(4)));
    c.exclude = { stat: stats[0], oid: this.oid() };
    c.excludesFile = { stat: stats[1], oid: this.oid() };
    c.ruleName = this.text();
    const count = this.varint();
    if (count === 0) return c;
    const all: CachedDir[] = [];
    c.root = this.dir(all);
    if (all.length !== count) throw new RangeError();
    const [valid, checkOnly, ruled] = [this.bits(), this.bits(), this.bits()];
    all.forEach((d, i) => {
      d.valid = valid.has(i);
      d.checkOnly = checkOnly.has(i);
      if (d.valid) d.stat = this.stat();
    });
    all.forEach((d, i) => {
      if (ruled.has(i)) d.rules = this.oid();
    });
    return c;
  }
  private dir(all: CachedDir[]): CachedDir {
    const names = this.varint();
    const below = this.varint();
    const d = new CachedDir(this.text());
    all.push(d);
    for (let i = 0; i < names; i++) d.untracked.push(this.text());
    for (let i = 0; i < below; i++) {
      const sub = this.dir(all);
      d.dirs.set(sub.name, sub);
    }
    return d;
  }
}
