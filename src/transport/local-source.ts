import type { Context } from "../context.js";
import { isDir, isLnk, isReg, type FileSystem } from "../platform/types.js";
import { Repository } from "../repository.js";
import { isGitDir, openLayout, readGitFile } from "../setup.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import { alloc, type BStr } from "../util/bytes.js";
import { fatal, isErrno, isMissing } from "../util/errors.js";
import { exists, readText } from "../util/fsutil.js";
import { isAbs, normalizeAbs } from "../util/paths.js";

/** Something on this machine that can be cloned: the git directory of a repository, or a bundle. */
export interface LocalSource {
  path: BStr;
  bundle: boolean;
}

/** Look for what a path stands for; parts of the name may be left out. */
export function findLocal(ctx: Context, typed: BStr): LocalSource | null {
  if (typed === "") return null;
  const { fs } = ctx;
  const base = under(ctx.cwd, typed.length > 1 ? typed.replace(/\/+$/, "") || "/" : typed);
  for (const end of ["/.git", "", ".git/.git", ".git"]) {
    const path = base + end;
    const st = fs.stat(path);
    if (!st) continue;
    if (isDir(st.mode)) {
      if (isGitDir(ctx, path)) return { path, bundle: false };
    } else if (isReg(st.mode) && st.size > 8 && startsWith(ctx, path, "gitdir: ")) {
      const target = readGitFile(ctx, path);
      if (target !== null) return { path: target, bundle: false };
    }
  }
  for (const end of [".bundle", ""]) {
    const path = base + end;
    const st = fs.stat(path);
    if (st && isReg(st.mode)) return { path, bundle: true };
  }
  return null;
}

/** A path in full, otherwise as the user typed it. */
export function under(dir: BStr, path: BStr): BStr {
  return isAbs(path) ? path : `${dir === "/" ? "" : dir}/${path}`;
}

function startsWith(ctx: Context, path: BStr, text: BStr): boolean {
  const { fs } = ctx;
  const fd = fs.open(path, "r");
  try {
    const buf = new Uint8Array(text.length);
    return fs.read(fd, buf, 0, buf.length, 0) === buf.length && buf.every((b, i) => b === text.charCodeAt(i));
  } finally {
    fs.close(fd);
  }
}

/** Open a repository on this machine whatever the environment says about ours. */
export function openLocal(ctx: Context, gitDir: BStr): Repository {
  const env = { ...ctx.env };
  for (const k of LOCAL_ENV) delete env[k];
  const inner = ctx.derive({ env });
  return new Repository(inner, openLayout(inner, gitDir, null));
}

/** Take over all object files, as further names for the same files where that is possible. */
export function copyObjects(ctx: Context, from: BStr, to: BStr, link: boolean, borrow: (dir: BStr) => void): void {
  const { fs } = ctx;
  const top = fs.lstat(from);
  if (top && isLnk(top.mode)) throw fatal(`'${from}' is a symlink, refusing to clone with --local`, "INVALID_ARGUMENT");
  const walk = (below: BStr): void => {
    for (const e of fs.readdir(from + below)) {
      const name = `${below}/${e.name}`;
      const st = fs.lstat(from + name);
      if (!st) continue;
      if (isLnk(st.mode)) throw fatal(`symlink '${name.slice(1)}' exists, refusing to clone with --local`, "INVALID_ARGUMENT");
      if (isDir(st.mode)) {
        if (!exists(fs, to + name)) fs.mkdir(to + name);
        walk(name);
      } else if (name === "/info/alternates") borrowAll(readText(fs, from + name) ?? "");
      else if (isReg(st.mode)) copyFile(name, st.mtimeSec);
    }
  };
  const borrowAll = (text: BStr): void => {
    for (const line of text.split("\n")) if (line !== "" && line[0] !== "#") borrow(isAbs(line) ? line : normalizeAbs(`${from}/${line}`));
  };
  const copyFile = (name: BStr, time: number): void => {
    if (link) {
      try {
        fs.link(from + name, to + name);
        return;
      } catch (e) {
        if (isMissing(e)) return;
        if (isErrno(e, "EEXIST")) return;
        link = false;
      }
    }
    copyBytes(fs, from + name, to + name);
    // The age tells later whether something nobody refers to may go.
    fs.utimes(to + name, time, time);
  };
  walk("");
}

/** Packs can be bigger than what fits into memory. */
function copyBytes(fs: FileSystem, from: BStr, to: BStr): void {
  const src = fs.open(from, "r");
  try {
    const dst = fs.open(to, "wx", 0o666);
    try {
      const buf = alloc(1 << 20);
      for (let n: number; (n = fs.read(src, buf, 0, buf.length, null)) > 0; ) fs.write(dst, buf, 0, n);
    } finally {
      fs.close(dst);
    }
  } finally {
    fs.close(src);
  }
}
