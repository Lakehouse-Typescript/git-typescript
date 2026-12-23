import type { Oid } from "../objects/hash.js";
import { bin, ByteWriter, toHex, type BStr } from "../util/bytes.js";

/** Remembered tree ids for unchanged directories ("TREE" extension). */
export class CacheTree {
  /** Index entries covered, or -1 when stale. */
  count = -1;
  oid: Oid | null = null;
  readonly children = new Map<BStr, CacheTree>();

  invalidate(path: BStr): void {
    let at: CacheTree | undefined = this;
    let from = 0;
    while (at) {
      at.count = -1;
      at.oid = null;
      const s = path.indexOf("/", from);
      if (s < 0) {
        at.children.delete(path.slice(from));
        return;
      }
      at = at.children.get(path.slice(from, s));
      from = s + 1;
    }
  }

  /** The node for a directory without a trailing slash; "" is this one. */
  at(dir: BStr, create = false): CacheTree | null {
    let node: CacheTree = this;
    if (dir === "") return node;
    for (const name of dir.split("/")) {
      let sub = node.children.get(name);
      if (!sub) {
        if (!create) return null;
        node.children.set(name, (sub = new CacheTree()));
      }
      node = sub;
    }
    return node;
  }

  /** Exchange a directory for one with other rows but the same tree. */
  graft(dir: BStr, node: CacheTree, rows: number): void {
    const slash = dir.lastIndexOf("/");
    const parent = this.at(slash < 0 ? "" : dir.slice(0, slash));
    if (!parent) return;
    parent.children.set(dir.slice(slash + 1), node);
    for (let at: CacheTree | null = this, from = 0; at; ) {
      if (at.count >= 0) at.count += node.count - rows;
      if (at === parent) return;
      const s = dir.indexOf("/", from);
      at = at.children.get(dir.slice(from, s)) ?? null;
      from = s + 1;
    }
  }

  clone(): CacheTree {
    const c = new CacheTree();
    c.count = this.count;
    c.oid = this.oid;
    for (const [name, t] of this.children) c.children.set(name, t.clone());
    return c;
  }

  static decode(b: Uint8Array, rawsz: number): CacheTree | null {
    let at = 0;
    const node = (): { name: BStr; t: CacheTree } | null => {
      const nul = b.indexOf(0, at);
      if (nul < 0) return null;
      const name = bin(b, at, nul);
      const nl = b.indexOf(10, nul);
      if (nl < 0) return null;
      const m = /^(-?\d+) (\d+)$/.exec(bin(b, nul + 1, nl));
      if (!m) return null;
      at = nl + 1;
      const t = new CacheTree();
      t.count = Number(m[1]);
      if (t.count >= 0) {
        if (at + rawsz > b.length) return null;
        t.oid = toHex(b, at, at + rawsz);
        at += rawsz;
      }
      for (let i = Number(m[2]); i > 0; i--) {
        const c = node();
        if (!c) return null;
        t.children.set(c.name, c.t);
      }
      return { name, t };
    };
    return b.length ? (node()?.t ?? null) : null;
  }

  encode(): Uint8Array {
    const w = new ByteWriter();
    const put = (name: BStr, t: CacheTree): void => {
      w.str(`${name}\0${t.count} ${t.children.size}\n`);
      if (t.count >= 0) w.hex(t.oid!);
      const kids = [...t.children].sort((a, b) => a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1));
      for (const [n, c] of kids) put(n, c);
    };
    put("", this);
    return w.done();
  }
}
