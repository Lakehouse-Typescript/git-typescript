import type { Repository } from "../repository.js";
import { toHex, unbin, type BStr } from "../util/bytes.js";
import { GitError, strerror } from "../util/errors.js";
import { exists, readDirOrEmpty, removeFile, removeTree } from "../util/fsutil.js";

/** A path for a colon-separated list. */
const quoted = (path: BStr): BStr => (/^"|:/.test(path) ? `"${path.replace(/["\\]/g, "\\$&")}"` : path);

/** An object directory of its own for objects that may turn out to be unwanted. */
export class Quarantine {
  private readonly forget: () => void;
  private moved = false;
  private readonly keeps: BStr[] = [];
  private constructor(
    private readonly repo: Repository,
    readonly dir: BStr,
  ) {
    this.forget = repo.ctx.onExit(() => this.finish());
  }

  static create(repo: Repository, purpose: BStr): Quarantine {
    const { ctx } = repo;
    const dir = `${repo.objectDir}/tmp_objdir-${purpose}-${toHex(ctx.platform.randomBytes(3))}`;
    try {
      ctx.fs.mkdir(dir, 0o700);
      const q = new Quarantine(repo, dir);
      ctx.fs.mkdir(dir + "/pack", 0o777);
      return q;
    } catch (e) {
      ctx.error(`unable to create temporary object directory in ${repo.show(repo.objectDir)}: ${strerror(e)}`);
      throw new GitError("FATAL", "unable to create temporary object directory", { cause: e });
    }
  }

  /** What makes other programs see the objects, and keeps them from updating refs. */
  get env(): Record<string, BStr> {
    const { repo } = this;
    const before = repo.ctx.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"];
    return {
      GIT_OBJECT_DIRECTORY: this.dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: before ? `${quoted(repo.objectDir)}:${before}` : quoted(repo.objectDir),
      GIT_QUARANTINE_PATH: this.dir,
    };
  }

  /** Move everything into the repository. `keep` is written to .keep files that guard new packs until `finish`. */
  release(keep: BStr): boolean {
    const { repo } = this;
    const { fs } = repo.ctx;
    for (const e of readDirOrEmpty(fs, this.dir + "/pack")) {
      if (!e.name.endsWith(".pack")) continue;
      const path = `${repo.objectDir}/pack/${e.name.slice(0, -4)}keep`;
      try {
        fs.writeFile(path, unbin(keep + "\n"), { flag: "wx", mode: 0o600 });
      } catch (x) {
        repo.ctx.error(`unable to create '${repo.show(path)}': ${strerror(x)}`);
        repo.ctx.error("unable to lock packfiles");
        return false;
      }
      this.keeps.push(path);
    }
    this.move("");
    removeTree(fs, this.dir);
    this.moved = true;
    repo.odb.refresh();
    return true;
  }

  private move(sub: BStr): void {
    const { repo } = this;
    const { fs } = repo.ctx;
    // An index makes its pack visible, so it goes last.
    const rank = (n: BStr): number => (n.endsWith(".idx") ? 3 : n.endsWith(".pack") ? 1 : n.endsWith(".keep") ? 0 : 2);
    for (const e of readDirOrEmpty(fs, this.dir + sub).sort((a, b) => rank(a.name) - rank(b.name))) {
      const path = `${sub}/${e.name}`;
      const to = repo.objectDir + path;
      if (e.kind === "dir") {
        if (!exists(fs, to)) {
          fs.mkdir(to, 0o777);
          repo.adjustShared(to, true);
        }
        this.move(path);
      } else if (exists(fs, to)) removeFile(fs, this.dir + path);
      else fs.rename(this.dir + path, to);
    }
  }

  /** Throw away what has not been released, and lift the guards from what has. */
  finish(): void {
    const { fs } = this.repo.ctx;
    for (const k of this.keeps.splice(0)) removeFile(fs, k);
    if (!this.moved) removeTree(fs, this.dir);
    this.moved = true;
    this.forget();
  }
}
