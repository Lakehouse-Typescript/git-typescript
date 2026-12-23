import type { Repository } from "../repository.js";
import { toHex, type BStr } from "../util/bytes.js";
import { GitError, strerror } from "../util/errors.js";
import { exists, readDirOrEmpty, removeFile, removeTree } from "../util/fsutil.js";

/** An object directory of its own for objects that may turn out to be unwanted. */
export class Quarantine {
  private readonly forget: () => void;
  private open = true;
  private constructor(
    private readonly repo: Repository,
    readonly dir: BStr,
  ) {
    this.forget = repo.ctx.onExit(() => this.drop());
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
      GIT_ALTERNATE_OBJECT_DIRECTORIES: before ? `${repo.objectDir}:${before}` : repo.objectDir,
      GIT_QUARANTINE_PATH: this.dir,
    };
  }

  /** Move everything into the repository. */
  release(): void {
    if (!this.open) return;
    const { repo } = this;
    this.open = false;
    this.move("");
    this.forget();
    removeTree(repo.ctx.fs, this.dir);
    repo.odb.refresh();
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

  drop(): void {
    if (!this.open) return;
    this.open = false;
    this.forget();
    removeTree(this.repo.ctx.fs, this.dir);
  }
}
