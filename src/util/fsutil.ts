import type { FileSystem } from "../platform/types.js";
import { isDir, isLnk, isReg } from "../platform/types.js";
import { bin, unbin, type BStr } from "./bytes.js";
import { isErrno, isMissing } from "./errors.js";
import { dirname, join } from "./paths.js";

export function readOrNull(fs: FileSystem, path: BStr): Uint8Array | null {
  try {
    return fs.readFile(path);
  } catch (e) {
    if (isMissing(e) || isErrno(e, "EISDIR")) return null;
    throw e;
  }
}

export function readText(fs: FileSystem, path: BStr): BStr | null {
  const b = readOrNull(fs, path);
  return b === null ? null : bin(b);
}

export function writeText(fs: FileSystem, path: BStr, text: BStr, mode?: number): void {
  fs.writeFile(path, unbin(text), mode === undefined ? {} : { mode });
}

export function appendText(fs: FileSystem, path: BStr, text: BStr): void {
  fs.writeFile(path, unbin(text), { flag: "a" });
}

/** Where a file really is when the path is a symbolic link; null when the links go in circles. */
export function followLinks(fs: FileSystem, path: BStr): BStr | null {
  for (let i = 0; i < 40; i++) {
    const st = fs.lstat(path);
    if (!st || !isLnk(st.mode)) return path;
    path = join(dirname(path), fs.readlink(path));
  }
  return null;
}
export function exists(fs: FileSystem, path: BStr): boolean {
  return fs.lstat(path) !== null;
}

/** Whether this is a file that we may run. */
export function isProgram(fs: FileSystem, path: BStr): boolean {
  try {
    const st = fs.stat(path);
    return st !== null && isReg(st.mode) && fs.access(path, 1);
  } catch {
    return false;
  }
}
export function isDirectory(fs: FileSystem, path: BStr): boolean {
  const s = fs.stat(path);
  return s !== null && isDir(s.mode);
}

/** mkdir -p. `onCreate` sees every directory that was made. */
export function mkdirs(fs: FileSystem, path: BStr, onCreate?: (dir: BStr) => void): void {
  try {
    fs.mkdir(path);
    onCreate?.(path);
    return;
  } catch (e) {
    if (isErrno(e, "EEXIST")) {
      if (isDirectory(fs, path)) return;
      // Says that it is no directory.
      fs.readdir(path);
      throw e;
    }
    if (!isErrno(e, "ENOENT")) throw e;
  }
  const up = dirname(path);
  if (up === path) return;
  mkdirs(fs, up, onCreate);
  try {
    fs.mkdir(path);
    onCreate?.(path);
  } catch (e) {
    if (!isErrno(e, "EEXIST")) throw e;
  }
}

export function removeFile(fs: FileSystem, path: BStr): boolean {
  try {
    fs.unlink(path);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

/** rm -rf; a missing path is fine, and so are files that somebody else removes meanwhile. The directory `here` stays, empty. */
export function removeTree(fs: FileSystem, path: BStr, here?: BStr): void {
  const s = fs.lstat(path);
  if (!s) return;
  if (!isDir(s.mode)) {
    removeFile(fs, path);
    return;
  }
  for (const e of fs.readdir(path)) {
    if (e.kind === "dir") removeTree(fs, path + "/" + e.name, here);
    else removeFile(fs, path + "/" + e.name);
  }
  if (!here || !`${here}/`.startsWith(`${path}/`)) fs.rmdir(path);
}

/** Remove now-empty parents of `path`, stopping at `stop` (which is kept) or `here`. */
export function removeEmptyParents(fs: FileSystem, path: BStr, stop: BStr, here?: BStr): void {
  let d = dirname(path);
  while (d.length > stop.length && d.startsWith(stop) && d !== here) {
    try {
      fs.rmdir(d);
    } catch {
      return;
    }
    d = dirname(d);
  }
}

export function readDirOrEmpty(fs: FileSystem, path: BStr): ReturnType<FileSystem["readdir"]> {
  try {
    return fs.readdir(path);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}
