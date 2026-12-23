import type { Repository } from "../repository.js";
import { isShared } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { isAbs, isInside, normalizeAbs, relative } from "../util/paths.js";

/** Paths as rev-parse prints them: from the current directory, unless a format was asked for. */
export class PathPrinter {
  format: "absolute" | "relative" | null = null;

  constructor(private readonly repo: Repository) {}

  /** `usual` is what to print without --path-format. */
  print(path: BStr, usual: BStr): BStr {
    if (this.format === null) return usual;
    const abs = this.real(path);
    return this.format === "absolute" ? abs : this.fromHere(abs);
  }

  gitDir(): BStr {
    const { gitDir, layout, prefix } = this.repo;
    const { shownGitDir } = layout;
    return this.print(gitDir, prefix === "" || isAbs(shownGitDir) ? shownGitDir : gitDir);
  }

  commonDir(): BStr {
    return this.print(this.repo.commonDir, this.below(this.shownCommonDir()));
  }

  /** A path in the git directory, moved to where the environment and the settings say. */
  gitPath(p: BStr): BStr {
    const { repo } = this;
    if (/^info\/+grafts$/.test(p)) p = "info/grafts";
    const shown = this.moved(p) ?? this.inside(isShared(p) ? this.shownCommonDir() : repo.layout.shownGitDir, p);
    // Relative names in these settings count from the top of the work tree.
    const base = repo.workTree !== null && repo.prefix !== "" ? repo.workTree : repo.ctx.cwd;
    return this.print(isAbs(shown) ? shown : `${base}/${shown}`, this.below(shown));
  }

  private moved(p: BStr): BStr | null {
    const { repo } = this;
    const { env } = repo.ctx;
    const under = (dir: BStr, name: BStr): BStr | null => (p === name || p.startsWith(name + "/") ? dir + p.slice(name.length) : null);
    if (p === "info/grafts" && env["GIT_GRAFT_FILE"]) return env["GIT_GRAFT_FILE"];
    if (p === "index" && env["GIT_INDEX_FILE"]) return env["GIT_INDEX_FILE"];
    if (env["GIT_OBJECT_DIRECTORY"]) return under(env["GIT_OBJECT_DIRECTORY"], "objects");
    const { objectPayload } = repo.layout;
    if (objectPayload !== null) return under(isAbs(objectPayload) ? objectPayload : this.inside(this.shownCommonDir(), objectPayload), "objects");
    const hooks = repo.config.path("core.hookspath", repo.ctx);
    return hooks === null ? null : under(hooks, "hooks");
  }

  private inside(dir: BStr, p: BStr): BStr {
    return dir === "." ? p : `${dir}/${p}`;
  }

  private shownCommonDir(): BStr {
    const { repo } = this;
    return repo.ctx.env["GIT_COMMON_DIR"] || (repo.commonDir === repo.gitDir ? repo.layout.shownGitDir : repo.commonDir);
  }

  /** A path from the top of the work tree as seen from the current directory. */
  private below(p: BStr): BStr {
    return isAbs(p) ? p : this.repo.prefix.replace(/[^/]+\//g, "../") + p;
  }

  up(): BStr {
    const { workTree, layout, prefix } = this.repo;
    if (workTree !== null && layout.prefix === null) return workTree;
    return prefix.replace(/[^/]+\//g, "../");
  }

  get insideGitDir(): boolean {
    return isInside(this.repo.gitDir, this.repo.ctx.cwd);
  }
  get insideWorkTree(): boolean {
    const { workTree, ctx } = this.repo;
    return workTree !== null && isInside(workTree, ctx.cwd);
  }

  /** Symbolic links resolved as far as the path exists. */
  real(path: BStr): BStr {
    const { fs } = this.repo.ctx;
    const abs = normalizeAbs(path);
    let rest = "";
    for (let dir = abs; dir !== ""; ) {
      try {
        const r = fs.realpath(dir);
        return rest === "" ? r : (r === "/" ? "" : r) + rest;
      } catch {
        const cut = dir.lastIndexOf("/");
        rest = dir.slice(cut) + rest;
        dir = dir.slice(0, cut);
      }
    }
    return abs;
  }

  /** Directories above end with a slash. */
  private fromHere(abs: BStr): BStr {
    const { cwd } = this.repo.ctx;
    const r = relative(cwd, abs);
    if (abs === cwd) return "./";
    return isInside(abs, cwd) ? r + "/" : r;
  }
}
