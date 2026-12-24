import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { isMissing, strerror } from "../util/errors.js";

/** How much there is in the object directory, and what should not be in it. */

export interface LooseUsage {
  count: number;
  bytes: number;
  /** Those that a pack has as well. */
  packed: number;
  garbage: number;
  garbageBytes: number;
}

/** Loose objects; `strict` names files that are none. */
export function looseUsage(repo: Repository, strict = false): LooseUsage {
  const { ctx, odb, algo } = repo;
  const u: LooseUsage = { count: 0, bytes: 0, packed: 0, garbage: 0, garbageBytes: 0 };
  for (let i = 0; i < 256; i++) {
    const two = i.toString(16).padStart(2, "0");
    const dir = `${odb.dir}/${two}`;
    let names: { name: BStr }[];
    try {
      names = ctx.fs.readdir(dir);
    } catch (e) {
      if (!isMissing(e) || ctx.fs.lstat(dir)) ctx.error(`unable to open ${odb.shown(dir)}: ${strerror(e)}`);
      continue;
    }
    for (const { name } of names) {
      const path = `${dir}/${name}`;
      const st = ctx.fs.lstat(path);
      if (name.length === algo.hexsz - 2 && /^[0-9a-f]+$/.test(name)) {
        if (!st || (st.mode & 0o170000) !== 0o100000) {
          if (strict) garbage(path);
          continue;
        }
        u.count++;
        u.bytes += st.blocks !== undefined ? st.blocks * 512 : st.size;
        if (strict && odb.findPacked(two + name)) u.packed++;
      } else if (strict) garbage(path);
    }
  }
  return u;

  function garbage(path: BStr): void {
    ctx.warning(`garbage found: ${odb.shown(path)}`);
    u.garbage++;
    u.garbageBytes += ctx.fs.stat(path)?.size ?? 0;
  }
}

export interface PackUsage {
  count: number;
  objects: number;
  bytes: number;
  garbage: number;
  garbageBytes: number;
}

const KEPT_APART = ["bisect", "rewritten", "worktree"];
/** What the git directory of a linked work tree has no use for, as it takes these from the main one. */
const USELESS = [
  "branches", "common", "hooks", "info", "info/sparse-checkout", ...KEPT_APART.map((n) => `logs/refs/${n}`), "lost-found", "objects", "refs", ...KEPT_APART.map((n) => `refs/${n}`),
  "remotes", "worktrees", "rr-cache", "svn", "config", "packed-refs", "shallow",
];

const KNOWN = ["idx", "rev", "pack", "bitmap", "keep", "promisor", "mtimes"];

/** Our own packs, with complaints about files in any pack directory that do not belong. */
export function packUsage(repo: Repository): PackUsage {
  const { ctx, odb } = repo;
  const u: PackUsage = { count: 0, objects: 0, bytes: 0, garbage: 0, garbageBytes: 0 };
  const garbage = (path: BStr, why: string): void => {
    ctx.warning(`${why}: ${odb.shown(path)}`);
    u.garbage++;
    u.garbageBytes += ctx.fs.stat(path)?.size ?? 0;
  };
  if (repo.gitDir !== repo.commonDir) {
    for (const name of USELESS) if (ctx.fs.stat(`${repo.gitDir}/${name}`)) garbage(`${repo.gitDir}/${name}`, "garbage found");
  }
  for (const dir of odb.directories().map((d) => `${d}/pack`)) {
    const rest: BStr[] = [];
    let names: { name: BStr }[] = [];
    try {
      names = ctx.fs.readdir(dir);
    } catch (e) {
      if (!isMissing(e)) ctx.error(`unable to open object pack directory: ${odb.shown(dir)}: ${strerror(e)}`);
    }
    for (const { name } of names) {
      if (name === "multi-pack-index" || name === "multi-pack-index.d" || /^multi-pack-index-.*\.(bitmap|rev)$/.test(name)) continue;
      const dot = name.lastIndexOf(".");
      if (dot >= 0 && KNOWN.includes(name.slice(dot + 1))) rest.push(name);
      else garbage(`${dir}/${name}`, "garbage found");
    }
    const groups = new Map<BStr, BStr[]>();
    for (const n of rest.sort()) {
      const base = n.slice(0, n.lastIndexOf("."));
      groups.set(base, [...(groups.get(base) ?? []), n]);
    }
    for (const [base, files] of groups) {
      const idx = files.includes(`${base}.idx`);
      const pack = files.includes(`${base}.pack`);
      if (idx && pack) continue;
      const why = idx ? "no corresponding .pack" : pack ? "no corresponding .idx" : "no corresponding .idx or .pack";
      for (const f of files) garbage(`${dir}/${f}`, why);
    }
  }
  for (const p of odb.packs()) {
    if (!p.local) continue;
    u.count++;
    u.objects += p.count;
    u.bytes += (ctx.fs.stat(p.packPath)?.size ?? 0) + (ctx.fs.stat(p.sidecar("idx"))?.size ?? 0);
  }
  return u;
}
