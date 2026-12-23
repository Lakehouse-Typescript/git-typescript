import { FsckOptions, isFsckId, type FsckId } from "../objects/fsck.js";
import { fsckSettings } from "../objects/fsck-config.js";
import { isNullOid } from "../objects/hash.js";
import type { DirEntry } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { bin, cmp, isSpaceCode, trimEndBytes, type BStr } from "../util/bytes.js";
import { isErrno, strerror } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { dirname, resolve } from "../util/paths.js";
import { isPseudoRef, isRootRef, isValidRefName } from "./names.js";

const HEADER = "# pack-refs with: ";

export interface VerifyOptions {
  strict?: boolean;
  /** Tell what is being looked at. */
  verbose?: boolean;
}

/** Look for refs that are damaged on disk and print what is wrong. False when there were errors. */
export function verifyRefs(repo: Repository, o: VerifyOptions = {}): boolean {
  const v = new Verifier(repo, o);
  const homes = [{ dir: repo.commonDir, prefix: "", id: null as BStr | null }];
  const linked = repo.ctx.fs.stat(`${repo.commonDir}/worktrees`) ? repo.ctx.fs.readdir(`${repo.commonDir}/worktrees`) : [];
  for (const e of linked) if (e.kind === "dir") homes.push({ dir: `${repo.commonDir}/worktrees/${e.name}`, prefix: `worktrees/${e.name}/`, id: e.name });
  for (const h of homes) {
    v.note("Checking references consistency");
    if (repo.refs.backend.verify) repo.refs.backend.verify(h.id, v);
    else v.directory(h.dir, h.prefix);
  }
  return v.ok;
}

export class Verifier {
  ok = true;
  private readonly levels = new FsckOptions();
  constructor(
    private readonly repo: Repository,
    private readonly o: VerifyOptions,
  ) {
    this.levels.strict = !!o.strict;
    fsckSettings(repo, this.levels, isFsckId);
  }

  note(text: BStr): void {
    if (this.o.verbose) this.repo.ctx.err(text + "\n");
  }

  report(where: BStr, id: FsckId, text: BStr): void {
    const level = this.levels.level(id);
    if (level === "ignore") return;
    const bad = level === "error" || level === "fatal";
    if (bad) this.ok = false;
    this.repo.ctx.err(`${bad ? "error" : "warning"}: ${where}: ${id}: ${text}\n`);
  }

  fail(text: BStr): void {
    this.ok = false;
    this.repo.ctx.error(text);
  }

  /** Where a symbolic ref leads. */
  target(where: BStr, target: BStr): void {
    if (!isRootRef(target) && !isValidRefName(target)) this.report(where, "badReferentName", `points to invalid refname '${target}'`);
    else if (!isRootRef(target) && !/^(refs|worktrees)\//.test(target)) this.report(where, "symrefTargetIsNotARef", `points to non-ref target '${target}'`);
    else if (/(^|\/)HEAD$/.test(where) && !/^refs\//.test(where) && !target.startsWith("refs/heads/")) this.report(where, "badHeadTarget", `HEAD points to non-branch '${target}'`);
  }

  // ---- files

  /** Refs of one work tree kept as files. */
  directory(dir: BStr, prefix: BStr): void {
    const { fs } = this.repo.ctx;
    this.walk(`${dir}/refs`, "refs/", prefix);
    for (const e of fs.readdir(dir).sort((a, b) => cmp(a.name, b.name))) {
      if (e.kind === "dir" || !isRootRef(e.name) || isPseudoRef(e.name)) continue;
      const before = this.ok;
      this.ok = true;
      this.file(`${dir}/${e.name}`, e.name, prefix);
      const fine = this.ok;
      this.ok = before && fine;
      // The first bad one ends it.
      if (!fine) break;
    }
    if (prefix === "") this.packed(`${dir}/packed-refs`);
  }

  private walk(dir: BStr, name: BStr, prefix: BStr): void {
    let list: DirEntry[];
    try {
      list = this.repo.ctx.fs.readdir(dir);
    } catch (e) {
      if (!isErrno(e, "ENOENT")) this.fail(`cannot open directory ${this.repo.showFile(dir)}: ${strerror(e)}`);
      return;
    }
    for (const e of list) {
      const path = `${dir}/${e.name}`;
      if (e.kind === "dir") this.walk(path, `${name}${e.name}/`, prefix);
      else if (!e.name.endsWith(".lock") || e.name.startsWith(".")) this.file(path, name + e.name, prefix);
    }
  }

  private file(path: BStr, name: BStr, prefix: BStr): void {
    const { fs } = this.repo.ctx;
    const where = prefix + name;
    this.note(`Checking ${where}`);
    if (!isRootRef(name) && !isValidRefName(name)) this.report(where, "badRefName", "invalid refname format");
    const kind = (fs.lstat(path)?.mode ?? 0) & 0o170000;
    if (kind === 0o120000) {
      this.report(where, "symlinkRef", "use deprecated symbolic link for symref");
      const link = fs.readlink(path);
      const full = resolve(fs.realpath(dirname(path)), link);
      const top = fs.realpath(this.repo.commonDir) + "/";
      this.target(where, full.startsWith(top) ? full.slice(top.length) : full);
      return;
    }
    if (kind !== 0o100000) {
      this.report(where, "badRefFiletype", "unexpected file type");
      return;
    }
    this.content(where, bin(fs.readFile(path)));
  }

  private content(where: BStr, text: BStr): void {
    if (text.startsWith("ref:")) {
      let at = 4;
      while (isSpaceCode(text.charCodeAt(at))) at++;
      const target = text.slice(at);
      const clean = trimEndBytes(target);
      if (!target.endsWith("\n")) this.report(where, "refMissingNewline", "misses LF at the end");
      if (target !== clean && target !== clean + "\n") this.report(where, "trailingRefContent", "has trailing whitespaces or newlines");
      this.target(where, clean);
      return;
    }
    const size = this.repo.algo.hexsz;
    const oid = text.slice(0, size);
    const rest = text.slice(size);
    if (!this.isHex(oid) || (rest !== "" && !isSpaceCode(rest.charCodeAt(0)))) {
      this.report(where, "badRefContent", trimEndBytes(text));
      return;
    }
    if (rest === "") this.report(where, "refMissingNewline", "misses LF at the end");
    else if (rest !== "\n") this.report(where, "trailingRefContent", `has trailing garbage: '${rest}'`);
    if (isNullOid(oid)) this.report(where, "badRefOid", `points to invalid object ID '${oid}'`);
  }

  private isHex(s: BStr): boolean {
    return s.length === this.repo.algo.hexsz && /^[0-9a-fA-F]+$/.test(s);
  }

  // ---- packed-refs

  private packed(path: BStr): void {
    const { fs } = this.repo.ctx;
    this.note(`Checking packed-refs file ${this.repo.showFile(path)}`);
    const st = fs.lstat(path);
    if (!st) return;
    const kind = st.mode & 0o170000;
    if (kind !== 0o100000) {
      this.report("packed-refs", "badRefFiletype", kind === 0o120000 ? "not a regular file but a symlink" : "not a regular file");
      return;
    }
    const text = readText(fs, path) ?? "";
    if (text === "") {
      this.report("packed-refs", "emptyPackedRefsFile", "file is empty");
      return;
    }
    const lines = text.split("\n");
    const tail = lines.pop()!;
    const before = this.ok;
    let sorted = false;
    let first = 0;
    if (lines[0]?.startsWith("#")) {
      first = 1;
      if (!lines[0].startsWith(HEADER)) this.report("packed-refs.header", "badPackedRefHeader", `'${lines[0]}' does not start with '${HEADER}'`);
      sorted = lines[0].slice(HEADER.length).split(" ").includes("sorted");
    }
    let afterRef = false;
    for (let i = first; i < lines.length; i++) {
      const line = lines[i]!;
      const peeled: boolean = afterRef && line.startsWith("^");
      if (peeled) this.peeledLine(line, i + 1);
      else this.refLine(line, i + 1);
      afterRef = !peeled;
    }
    if (tail !== "") this.report(`packed-refs line ${lines.length + 1}`, "packedRefEntryNotTerminated", `'${tail}' is not terminated with a newline`);
    if (!sorted || this.ok !== before) return;
    let last = "";
    for (let i = first; i < lines.length; i++) {
      if (lines[i]!.startsWith("^")) continue;
      const name = lines[i]!.slice(this.repo.algo.hexsz + 1);
      if (name <= last) {
        this.report(`packed-refs line ${i + 1}`, "packedRefUnsorted", `refname '${name}' is less than previous refname '${last}'`);
        return;
      }
      last = name;
    }
  }

  private refLine(line: BStr, at: number): void {
    const where = `packed-refs line ${at}`;
    const size = this.repo.algo.hexsz;
    const oid = line.slice(0, size);
    if (!this.isHex(oid)) {
      this.report(where, "badPackedRefEntry", `'${line}' has invalid oid`);
      return;
    }
    const gap = line.charAt(size);
    if (gap === "" || !isSpaceCode(gap.charCodeAt(0))) {
      this.report(where, "badPackedRefEntry", `has no space after oid '${oid}' but with '${line.slice(size)}'`);
      return;
    }
    const name = line.slice(size + 1);
    const nul = name.indexOf("\0");
    if (nul >= 0) this.report(where, "badPackedRefEntry", `refname '${name.slice(0, nul)}' contains NULL binaries`);
    else if (!isValidRefName(name)) this.report(where, "badRefName", `has bad refname '${name}'`);
  }

  private peeledLine(line: BStr, at: number): void {
    const where = `packed-refs line ${at}`;
    const size = this.repo.algo.hexsz;
    if (!this.isHex(line.slice(1, size + 1))) this.report(where, "badPackedRefEntry", `'${line.slice(1)}' has invalid peeled oid`);
    else if (line.length > size + 1) this.report(where, "badPackedRefEntry", `has trailing garbage after peeled oid '${line.slice(size + 1)}'`);
  }
}
