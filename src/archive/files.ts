import { DriverSet } from "../diff/driver.js";
import type { Oid } from "../objects/hash.js";
import { pourObject } from "../objects/pour.js";
import { MODE_TREE, TOO_DEEP } from "../objects/tree.js";
import { isDir, isGitlink, isReg } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { expandFormat } from "../revision/pretty.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { Attributes } from "../worktree/attributes.js";
import { Converter, isBinary, type SmudgeMeta } from "../worktree/convert.js";
import { Pathspec } from "../worktree/pathspec.js";
import type { ArchiveEntry, Body } from "./format.js";

/** What is archived. */
export interface Subject {
  tree: Oid;
  commit: Oid | null;
  /** Full name of the branch or tag given, for filters. */
  ref: BStr | null;
}

export interface FileOptions {
  /** Put before every path. */
  prefix: BStr;
  /** Take .gitattributes files from the work tree, not from the tree. */
  worktreeAttributes: boolean;
}

/** Finds the files of a tree that go into an archive, as they would look when checked out. */
export class TreeFiles {
  private readonly attributes: Attributes;
  private readonly converter: Converter;
  private readonly drivers: DriverSet;
  private readonly pathspec: Pathspec;
  private readonly meta: SmudgeMeta;
  private readonly bigFile: number;
  /** Directories that are announced once something in them is. */
  private pending: ArchiveEntry[] = [];
  private readonly describes = { left: 1 };

  constructor(
    private readonly repo: Repository,
    private readonly subject: Subject,
    paths: readonly BStr[],
    private readonly o: FileOptions,
  ) {
    this.attributes = o.worktreeAttributes ? new Attributes(repo, "checkin", () => null) : new Attributes(repo, "index", undefined, subject.tree);
    this.converter = new Converter(repo, this.attributes);
    this.bigFile = repo.config.int("core.bigfilethreshold", 512 << 20);
    this.drivers = new DriverSet(this.attributes, repo.config, this.bigFile);
    this.meta = { ...(subject.ref !== null ? { ref: subject.ref } : {}), treeish: subject.commit ?? subject.tree };
    for (const p of paths) this.require(p);
    this.pathspec = Pathspec.parse(repo, paths, {}, () => this.attributes);
  }

  /** Complain about a path that selects nothing, or something out of reach. */
  private require(arg: BStr): void {
    const { repo } = this;
    const spec = Pathspec.parse(repo, [arg], { preferCwd: true }, () => this.attributes);
    let found = false;
    const visit = (tree: Oid, dir: BStr): void => {
      for (const e of repo.tree(tree)) {
        const path = dir + e.name;
        const sub = isDir(e.mode);
        const hit = spec.matches(path, sub || isGitlink(e.mode));
        if (hit && !sub && !path.startsWith(repo.prefix)) throw fatal(`pathspec '${arg}' matches files outside the current directory`);
        found ||= hit;
        if (sub && spec.mayContain(path)) visit(e.oid, `${path}/`);
      }
    };
    visit(this.subject.tree, "");
    if (!found) throw fatal(`pathspec '${arg}' did not match any files`, "NOT_FOUND");
  }

  each(emit: (e: ArchiveEntry) => void): void {
    const { repo, o, subject } = this;
    const top = o.prefix.replace(/\/+$/, "/");
    if (top.endsWith("/")) emit({ path: top, source: "", mode: MODE_TREE, oid: subject.tree, body: NOTHING });
    // Nothing comes out of a directory that is left out itself.
    for (let at = repo.prefix.indexOf("/"); at >= 0; at = repo.prefix.indexOf("/", at + 1)) if (this.ignored(repo.prefix.slice(0, at + 1))) return;
    const from = repo.prefix === "" ? { mode: MODE_TREE, oid: subject.tree } : repo.treeEntry(subject.tree, repo.prefix);
    if (from && isDir(from.mode)) this.visit(from.oid, "", emit);
  }

  private visit(tree: Oid, dir: BStr, emit: (e: ArchiveEntry) => void): void {
    const { repo, o } = this;
    if (repo.tooDeep(dir)) {
      repo.ctx.error(TOO_DEEP);
      throw fatal(`failed to unpack tree object ${this.subject.tree}`);
    }
    for (const { name, mode, oid } of repo.tree(tree)) {
      const source = dir + name;
      const path = repo.prefix + source;
      if (isDir(mode)) {
        if (!this.pathspec.mayContain(path) || this.ignored(`${path}/`)) continue;
        const before = this.pending;
        this.pending = [...before, { path: `${o.prefix}${source}/`, source, mode, oid, body: NOTHING }];
        this.visit(oid, `${source}/`, emit);
        // What is left of the list says that nothing came of it.
        this.pending = this.pending.length ? before : [];
        continue;
      }
      const sub = isGitlink(mode);
      if (!this.pathspec.matches(path, sub)) continue;
      for (const d of this.pending) emit(d);
      this.pending = [];
      if (this.ignored(sub ? `${path}/` : path)) continue;
      emit({ path: o.prefix + source + (sub ? "/" : ""), source: path, mode, oid, body: sub ? NOTHING : this.content(path, mode, oid) });
    }
  }

  private ignored(path: BStr): boolean {
    return this.attributes.get(path, "export-ignore") === true;
  }

  private content(path: BStr, mode: number, oid: Oid): Body {
    const { repo, converter, subject } = this;
    if (!isReg(mode)) return repo.blob(oid);
    const expand = this.attributes.get(path, "export-subst") === true;
    const { size } = repo.odb.info(oid);
    // Big files go into the archive as they are.
    if (size > this.bigFile && !expand) return { size, pour: (emit) => pourObject(repo.odb, oid, emit) };
    const data = converter.toWorktree(path, repo.blob(oid), { ...this.meta, blob: oid });
    return expand && subject.commit !== null ? this.expand(data, subject.commit) : data;
  }

  /** Replace "$Format:...$" by what the format says about the commit. */
  private expand(data: Uint8Array, commit: Oid): Uint8Array {
    const s = bin(data);
    if (!s.includes("$Format:")) return data;
    return unbin(s.replace(/\$Format:([^$]*)\$/g, (_, format: BStr) => expandFormat(this.repo, commit, format, { describes: this.describes })));
  }

  /** `path` is null for a file without attributes. */
  isBinary(path: BStr | null, start: Uint8Array): boolean {
    return (path === null ? null : this.drivers.forPath(path).binary) ?? isBinary(start);
  }
}

const NOTHING = new Uint8Array(0);
