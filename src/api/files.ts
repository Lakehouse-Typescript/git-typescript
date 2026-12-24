import { FsError, type MemoryFileSystem } from "../platform/memory-fs.js";
import { isDir, type EntryKind } from "../platform/types.js";
import { fromText, textBytes, toText, type BStr } from "../util/bytes.js";
import { mkdirs, removeTree } from "../util/fsutil.js";
import { dirname, resolve } from "../util/paths.js";

export interface FileInfo {
  kind: "file" | "dir";
  size: number;
  modified: Date;
}

/** The files of a `Git` that has a file system of its own. Relative paths start from its directory. */
export class Files {
  constructor(
    /** What git itself works with. Paths are byte strings there. */
    readonly system: MemoryFileSystem,
    private readonly cwd: string = "/",
  ) {}

  private at<T>(path: string, f: (fs: MemoryFileSystem, path: BStr) => T): T {
    try {
      return f(this.system, resolve(fromText(this.cwd), fromText(path)));
    } catch (e) {
      throw e instanceof FsError ? new FsError(e.code, e.syscall, toText(e.path)) : e;
    }
  }

  readFile(path: string): Uint8Array<ArrayBuffer> {
    return this.at(path, (fs, p) => new Uint8Array(fs.readFile(p)));
  }
  readTextFile(path: string): string {
    return new TextDecoder().decode(this.readFile(path));
  }
  /** Write a whole file, creating the directories it needs. */
  writeFile(path: string, data: string | Uint8Array, o: { executable?: boolean } = {}): void {
    this.at(path, (fs, p) => {
      mkdirs(fs, dirname(p));
      fs.writeFile(p, typeof data === "string" ? textBytes(data) : data);
      if (o.executable !== undefined) fs.chmod(p, o.executable ? 0o755 : 0o644);
    });
  }
  makeDirectory(path: string): void {
    this.at(path, mkdirs);
  }
  /** Names in a directory, in order. */
  list(path = "."): { name: string; kind: EntryKind }[] {
    return this.at(path, (fs, p) => fs.readdir(p).map((e) => ({ name: toText(e.name), kind: e.kind })));
  }
  /** Null when nothing is there. */
  info(path: string): FileInfo | null {
    return this.at(path, (fs, p) => {
      const s = fs.stat(p);
      return s && { kind: isDir(s.mode) ? "dir" : "file", size: s.size, modified: new Date(s.mtimeSec * 1000 + s.mtimeNsec / 1e6) };
    });
  }
  rename(from: string, to: string): void {
    this.at(from, (fs, a) => fs.rename(a, resolve(fromText(this.cwd), fromText(to))));
  }
  /** Remove a file, or a directory with everything in it. */
  remove(path: string): void {
    this.at(path, removeTree);
  }
}
