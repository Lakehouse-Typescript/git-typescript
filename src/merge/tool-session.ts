import { makeEntry, type Index, type IndexEntry } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { isDir, isGitlink, isLnk, isReg, type Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import type { ToolFiles } from "../tools/tool.js";
import type { ChosenTool, Toolbox } from "../tools/toolbox.js";
import { bin, toHex, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";
import { mkdirs, removeFile, removeTree } from "../util/fsutil.js";
import { basename, dirname } from "../util/paths.js";
import { tempDir } from "../util/tempfile.js";
import { ask } from "../worktree/prompt.js";
import { WorkTree } from "../worktree/worktree.js";
import { merge3 } from "./merge3.js";

export interface ToolSessionOptions {
  tool: ChosenTool;
  /** Ask before each start of the tool. */
  prompt: boolean;
  keepBackup: boolean;
  keepTemporaries: boolean;
  /** Put the versions in a directory of their own instead of next to the file. */
  writeToTemp: boolean;
  /** Show the tool only what is still in conflict. */
  hideResolved: boolean;
}

type Stages = readonly [base: IndexEntry | null, local: IndexEntry | null, remote: IndexEntry | null];

/** Settles unmerged paths together with the user: a program merges contents, questions decide the rest. */
export class ToolSession {
  private readonly top: BStr;
  private readonly wt: WorkTree;

  constructor(
    private readonly repo: Repository,
    private readonly toolbox: Toolbox,
    private readonly o: ToolSessionOptions,
  ) {
    this.top = repo.requireWorkTree();
    this.wt = new WorkTree(repo);
  }

  /** False when the path is left as it is. */
  async resolve(path: BStr): Promise<boolean> {
    const { ctx } = this.repo;
    if (!this.toolbox.check(this.o.tool.name)) return false;
    const stages = this.repo.readIndex().stages(path);
    if (!stages.some((e) => e)) {
      ctx.out(`${path}: file does not need merging\n`);
      return false;
    }
    const [, local, remote] = stages;
    const tell = (kind: string): void => {
      ctx.out(`${kind} merge conflict for '${path}':\n  {local}: ${this.describe(stages, local)}\n  {remote}: ${this.describe(stages, remote)}\n`);
    };
    if ([local, remote].some((e) => e && isGitlink(e.mode))) {
      tell("Submodule");
      return this.pickSide(stages, (e, side) => this.settleSubmodule(path, stages, e, side));
    }
    if (!local || !remote) {
      tell("Deleted");
      return this.keepOrDelete(path, stages[0] !== null) || this.giveUp(path, stages);
    }
    if (isLnk(local.mode) || isLnk(remote.mode)) {
      tell("Symbolic link");
      return this.pickSide(stages, (e) => this.take(path, e!)) || this.giveUp(path, stages);
    }
    tell("Normal");
    if (this.o.prompt && ask(ctx, `Hit return to start merge resolution tool (${this.o.tool.name}): `) === null) return false;
    return this.merge(path, stages);
  }

  private describe([base]: Stages, e: IndexEntry | null): BStr {
    if (!e) return "deleted";
    if (isGitlink(e.mode)) return `submodule commit ${e.oid}`;
    if (isLnk(e.mode)) return `a symbolic link -> '${bin(this.repo.blob(e.oid))}'`;
    return base ? "modified file" : "created file";
  }

  // ---- questions

  private pickSide([, local, remote]: Stages, settle: (e: IndexEntry | null, side: "local" | "remote") => void): boolean {
    for (;;) {
      const answer = ask(this.repo.ctx, "Use (l)ocal or (r)emote, or (a)bort? ");
      if (answer === null || /^a/i.test(answer)) return false;
      if (!/^[lr]/i.test(answer)) continue;
      if (/^l/i.test(answer)) settle(local, "local");
      else settle(remote, "remote");
      return true;
    }
  }

  private keepOrDelete(path: BStr, modified: boolean): boolean {
    for (;;) {
      const answer = ask(this.repo.ctx, `Use (${modified ? "m)odified" : "c)reated"} or (d)eleted file, or (a)bort? `);
      if (answer === null || /^a/i.test(answer)) return false;
      if (/^[mc]/i.test(answer)) {
        if (this.o.keepBackup) this.backUp(path, `${path}.orig`);
        this.add(path);
        return true;
      }
      if (/^d/i.test(answer)) {
        this.change((ix) => ix.remove(path));
        this.wt.remove(path);
        return true;
      }
    }
  }

  /** Leave the path as it is, and the versions next to it if the user wants them. */
  private giveUp(path: BStr, stages: Stages): boolean {
    if (this.o.keepTemporaries) {
      using temp = new Versions(this.repo, this.wt, path, this.o.writeToTemp);
      temp.write(stages);
      temp.keep();
    }
    return false;
  }

  // ---- index and files

  private change(edit: (ix: Index) => void): void {
    using lock = this.repo.lockIndex();
    const ix = this.repo.readIndex();
    edit(ix);
    ix.writeTo(lock);
  }
  /** Record the file as it is now, even if that is gone. */
  private add(path: BStr): void {
    this.change((ix) => {
      const st = this.wt.lstat(path);
      if (st) ix.add(this.wt.entryFor(ix, path, st));
      else ix.remove(path);
    });
  }
  /** Take one version as it is. */
  private take(path: BStr, version: IndexEntry): void {
    const e = makeEntry(path, version.mode, version.oid);
    this.change((ix) => {
      ix.add(e);
      this.wt.checkout(e, { force: true });
    });
  }

  private settleSubmodule(path: BStr, [, local, remote]: Stages, chosen: IndexEntry | null, side: "local" | "remote"): void {
    const st = this.wt.lstat(path);
    if (!chosen) {
      const files = this.filesAt(side === "local" ? "HEAD" : "MERGE_HEAD", path);
      if (st && !(files.length && isDir(st.mode))) this.moveAside(path);
      this.change((ix) => {
        ix.remove(path);
        for (const e of files) {
          ix.add(e);
          if (!this.wt.lstat(e.path)) this.wt.checkout(e);
        }
      });
      return;
    }
    const both = local && remote && isGitlink(local.mode) && isGitlink(remote.mode);
    const own = side === "local" && st !== null && isDir(st.mode) === isGitlink(chosen.mode);
    if (st && !both && !own) this.moveAside(path);
    this.take(path, chosen);
  }
  private filesAt(commit: BStr, path: BStr): IndexEntry[] {
    const { repo } = this;
    const oid = repo.refs.oid(commit);
    const at = oid === null ? null : repo.treeEntry(oid, `${path}/`);
    if (!at) return [];
    const list = (tree: Oid, dir: BStr): IndexEntry[] =>
      repo.tree(tree).flatMap((e) => (isDir(e.mode) ? list(e.oid, `${dir}${e.name}/`) : [makeEntry(dir + e.name, e.mode, e.oid)]));
    return list(at.oid, `${path}/`);
  }
  private moveAside(path: BStr): void {
    const to = `${path}.orig`;
    try {
      this.repo.ctx.fs.rename(this.wt.abs(path), this.wt.abs(to));
    } catch (e) {
      throw fatal(`cannot move '${path}' to '${to}': ${strerror(e)}`);
    }
    this.wt.forgetMade();
  }

  /** Copy a regular file. */
  private backUp(path: BStr, to: BStr): boolean {
    const { fs } = this.repo.ctx;
    const st = this.wt.lstat(path);
    if (!st || !isReg(st.mode)) return false;
    fs.writeFile(this.abs(to), fs.readFile(this.wt.abs(path)), { mode: st.mode & 0o777 });
    return true;
  }
  private abs(path: BStr): BStr {
    return path.startsWith("/") ? path : `${this.top}/${path}`;
  }

  // ---- the tool

  private async merge(path: BStr, stages: Stages): Promise<boolean> {
    const { fs } = this.repo.ctx;
    const { o, toolbox } = this;
    using temp = new Versions(this.repo, this.wt, path, o.writeToTemp);
    const saved = this.backUp(path, temp.backup);
    const files = temp.write(stages);
    if (o.hideResolved && files.hasBase) temp.hideResolved(files);
    const before = this.wt.lstat(path);
    const status = await toolbox.run(o.tool.name, files);
    const done = toolbox.trusted(o.tool.name) ? status === 0 : changed(before, this.wt.lstat(path)) || this.confirms(path);
    if (!done) {
      toolbox.complain(`merge of ${path} failed\n`);
      if (saved) fs.rename(this.abs(temp.backup), this.wt.abs(path));
      if (o.keepTemporaries) temp.keep();
      return false;
    }
    if (saved && o.keepBackup) {
      const to = this.wt.abs(`${path}.orig`);
      fs.writeFile(to, fs.readFile(this.abs(temp.backup)), { mode: (before?.mode ?? 0o644) & 0o777 });
    }
    this.add(path);
    return true;
  }

  private confirms(path: BStr): boolean {
    for (;;) {
      this.repo.ctx.out(`${path} seems unchanged.\n`);
      const answer = ask(this.repo.ctx, "Was the merge successful [y/n]? ");
      if (answer === null || /^n/i.test(answer)) return false;
      if (/^y/i.test(answer)) return true;
    }
  }
}

const changed = (a: Stat | null, b: Stat | null): boolean =>
  b !== null && (a === null || a.mtimeSec !== b.mtimeSec || a.mtimeNsec !== b.mtimeNsec || a.size !== b.size || a.ino !== b.ino);

/** The versions of one file while a tool runs. They go away afterwards. */
class Versions {
  readonly backup: BStr;
  private readonly name: (what: string) => BStr;
  private readonly made: BStr[] = [];
  private readonly dir: BStr | null;
  private kept = false;
  private readonly forget: () => void;

  constructor(
    private readonly repo: Repository,
    private readonly wt: WorkTree,
    private readonly path: BStr,
    inTemp: boolean,
  ) {
    const { ctx } = repo;
    const file = basename(path);
    const dot = file.lastIndexOf(".");
    const [stem, ext] = dot < 0 ? [file, ""] : [file.slice(0, dot), file.slice(dot)];
    const folder = dirname(path);
    this.dir = inTemp ? `${tempDir(ctx)}/git-mergetool-${toHex(ctx.platform.randomBytes(3))}` : null;
    if (this.dir !== null) ctx.fs.mkdir(this.dir, 0o700);
    const lead = this.dir ?? (folder === "." ? "." : `./${folder}`);
    this.name = (what) => `${lead}/${stem}_${what}_${ctx.platform.pid()}${ext}`;
    this.backup = this.name("BACKUP");
    this.made.push(this.abs(this.backup));
    this.forget = ctx.onExit(() => this.remove());
  }
  private abs(path: BStr): BStr {
    return path.startsWith("/") ? path : `${this.repo.workTree}/${path}`;
  }

  write([base, local, remote]: Stages): ToolFiles {
    const put = (what: string, e: IndexEntry | null): BStr => {
      const name = this.name(what);
      const abs = this.abs(name);
      if (this.dir === null) mkdirs(this.repo.ctx.fs, dirname(abs));
      this.made.push(abs);
      const data = e ? this.wt.writeConverter().toWorktree(this.path, this.repo.blob(e.oid), { blob: e.oid }) : new Uint8Array(0);
      this.repo.ctx.fs.writeFile(abs, data, { flag: "wx", mode: 0o600 });
      return name;
    };
    return { base: put("BASE", base), local: put("LOCAL", local), remote: put("REMOTE", remote), merged: this.path, backup: this.backup, hasBase: base !== null };
  }

  /** Put what merges by itself into both sides. */
  hideResolved({ base, local, remote }: ToolFiles): void {
    const { fs } = this.repo.ctx;
    const [b, x, y] = [base, local, remote].map((f) => fs.readFile(this.abs(f))) as [Uint8Array, Uint8Array, Uint8Array];
    fs.writeFile(this.abs(local), merge3(b, x, y, { level: "zealous-alnum", favor: "ours" }).text);
    fs.writeFile(this.abs(remote), merge3(b, x, y, { level: "zealous-alnum", favor: "theirs" }).text);
  }

  /** Leave them for the user. */
  keep(): void {
    this.kept = true;
  }
  private remove(): void {
    const { fs } = this.repo.ctx;
    if (this.dir !== null) removeTree(fs, this.dir);
    else for (const f of this.made) removeFile(fs, f);
  }
  [Symbol.dispose](): void {
    this.forget();
    if (this.kept) return;
    this.remove();
  }
}
