import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { makeEntry, type Index, type IndexEntry } from "../index/index.js";
import { modeStr, modeType } from "../objects/tree.js";
import { S_IFMT, S_IFREG, type Stat } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { openSubmodule } from "../submodule/repo.js";
import { isActiveSubmodule } from "../submodule/modules.js";
import { bin, EMPTY, type BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { readOrNull } from "../util/fsutil.js";
import { quotePath } from "../util/quote.js";
import { listTree } from "../diff/compare.js";
import { Attributes, lazyIndex } from "../worktree/attributes.js";
import { Converter } from "../worktree/convert.js";
import { Ignore, parseIgnore, parseIgnoreLine, type IgnorePattern } from "../worktree/ignore.js";
import { Pathspec } from "../worktree/pathspec.js";
import { listUntracked } from "../worktree/untracked.js";
import { WorkTree } from "../worktree/worktree.js";

export function lsFiles(c: Invocation): number {
  const l = new Lister(c);
  return l.run();
}

class Lister {
  private nul = false;
  private tag = false;
  private valid = false;
  private fsmonitor = false;
  private cached = false;
  private deleted = false;
  private modified = false;
  private others = false;
  private onlyIgnored = false;
  private stage = false;
  private killed = false;
  private directory = false;
  private eol = false;
  private emptyDirs = true;
  private unmerged = false;
  private resolveUndo = false;
  private fullName = false;
  private recurse = false;
  private errorUnmatch = false;
  private withTree: BStr | null = null;
  private abbrev: number | null = 0;
  private debug = false;
  private dedup = false;
  private sparse = false;
  private format: BStr | null = null;
  private standard = false;
  private perDir: BStr | null = null;
  private readonly extra: IgnorePattern[] = [];
  private readonly files: IgnorePattern[] = [];
  private patterns = false;

  private readonly used = new Set<number>();
  private spec = Pathspec.ALL;
  private ignore: Ignore | null = null;
  private buffer: BStr[] = [];
  private readonly quoteHigh: boolean;

  constructor(private readonly c: Invocation) {
    this.quoteHigh = c.repo.config.bool("core.quotepath", true);
  }

  private options(): Options {
    const { ctx } = this.c;
    const o = new Options(ctx, ["git ls-files [<options>] [<file>...]"])
      .flag("z", "separate paths with the NUL character", () => (this.nul = true))
      .flag("t", "identify the file status with tags", () => (this.tag = true))
      .flag("v", "use lowercase letters for 'assume unchanged' files", () => (this.valid = true))
      .flag("f", "use lowercase letters for 'fsmonitor clean' files", () => (this.fsmonitor = true))
      .bool("c,cached", "show cached files in the output (default)", (v) => (this.cached = v))
      .bool("d,deleted", "show deleted files in the output", (v) => (this.deleted = v))
      .bool("m,modified", "show modified files in the output", (v) => (this.modified = v))
      .bool("o,others", "show other files in the output", (v) => (this.others = v))
      .bool("i,ignored", "show ignored files in the output", (v) => (this.onlyIgnored = v))
      .bool("s,stage", "show staged contents' object name in the output", (v) => (this.stage = v))
      .bool("k,killed", "show files on the filesystem that need to be removed", (v) => (this.killed = v))
      .bool("directory", "show 'other' directories' names only", (v) => (this.directory = v))
      .bool("eol", "show line endings of files", (v) => (this.eol = v))
      .bool("empty-directory", "don't show empty directories", (v) => (this.emptyDirs = v))
      .bool("u,unmerged", "show unmerged files in the output", (v) => (this.unmerged = v))
      .bool("resolve-undo", "show resolve-undo information", (v) => (this.resolveUndo = v))
      .call("x,exclude", "pattern", "skip files matching pattern", (v) => {
        this.patterns = true;
        const p = parseIgnoreLine(v, "", "--exclude option", this.extra.length + 1);
        if (p) this.extra.push(p);
      }, { noNeg: true })
      .call("X,exclude-from", "file", "read exclude patterns from <file>", (v) => {
        this.patterns = true;
        const b = readOrNull(ctx.fs, ctx.abs(v));
        if (b === null) throw fatal(`cannot use ${v} as an exclude file`);
        this.files.push(...parseIgnore(bin(b), "", v));
      }, { noNeg: true })
      .str("exclude-per-directory", "file", "read additional per-directory exclude patterns in <file>", (v) => {
        this.patterns = true;
        this.perDir = v;
      })
      .flag("exclude-standard", "add the standard git exclusions", () => {
        this.patterns = true;
        this.standard = true;
      })
      .flag("full-name", "make the output relative to the project top directory", () => (this.fullName = true))
      .bool("recurse-submodules", "recurse through submodules", (v) => (this.recurse = v))
      .bool("error-unmatch", "report an error if any <file> matches no selected path", (v) => (this.errorUnmatch = v))
      .str("with-tree", "tree-ish", "pretend that paths removed since <tree-ish> are still present", (v) => (this.withTree = v))
      .opt("abbrev", "n", "use <n> digits to display object names", (v, off, how) => {
        if (off) this.abbrev = 0;
        else if (v === null) this.abbrev = null;
        else {
          if (!/^\d+$/.test(v)) throw o.fail(`${how.described} expects a numerical value`);
          this.abbrev = Number(v) === 0 ? 0 : Math.max(4, Number(v));
        }
      })
      .bool("debug", "show debugging data", (v) => (this.debug = v))
      .bool("deduplicate", "suppress duplicate entries", (v) => (this.dedup = v))
      .bool("sparse", "show sparse directories in the presence of a sparse index", (v) => (this.sparse = v))
      .str("format", "format", "format to use for the output", (v) => (this.format = v), { noNeg: true });
    return o;
  }

  run(): number {
    const { ctx, repo } = this.c;
    const o = this.options();
    const args = o.parse(this.c.args);
    if (this.format !== null && (this.stage || this.others || this.killed || this.tag || this.resolveUndo || this.dedup || this.eol)) {
      throw o.usageFatal("--format cannot be used with -s, -o, -k, -t, --resolve-undo, --deduplicate, --eol");
    }
    if (this.unmerged) this.stage = true;
    if (this.tag || this.stage) this.dedup = false;
    if (this.valid || this.fsmonitor) this.tag = true;
    if (this.others || this.killed || this.modified || this.deleted) {
      if (repo.workTree === null) throw fatal("this operation must be run in a work tree");
    }
    if (this.recurse) {
      if (this.deleted || this.others || this.unmerged || this.killed || this.modified || this.resolveUndo || this.withTree !== null) throw fatal("ls-files --recurse-submodules unsupported mode");
      if (this.errorUnmatch) throw fatal("ls-files --recurse-submodules does not support --error-unmatch");
    }
    const attributes = new Attributes(repo, "checkin", lazyIndex(repo));
    this.spec = Pathspec.parse(repo, args, { preferCwd: true }, () => attributes);
    if (this.onlyIgnored && !this.others && !this.cached) throw fatal("ls-files -i must be used with either -o or -c");
    if (this.onlyIgnored && !this.patterns) throw fatal("ls-files --ignored needs some exclude pattern");
    if (!(this.stage || this.deleted || this.others || this.unmerged || this.killed || this.modified || this.resolveUndo)) this.cached = true;

    const ix = repo.readIndex();
    if (this.fsmonitor) ix.askMonitor();
    if (this.patterns) {
      this.ignore = new Ignore(repo, { standard: this.standard, ...(this.perDir !== null ? { perDirectory: this.perDir } : {}), extra: this.extra, files: this.files, index: () => ix });
    }
    if (this.withTree !== null) this.overlay(ix, this.withTree);
    if (this.others || this.killed) this.showOthers(ix);
    if (this.cached || this.stage || this.deleted || this.modified) this.showIndex(repo, ix, "");
    if (this.resolveUndo) this.showUndo(ix);
    this.flush();
    if (this.errorUnmatch) {
      const missing = this.spec.unused(this.used);
      for (const m of missing) ctx.error(`pathspec '${m.original}' did not match any file(s) known to git`);
      if (missing.length) {
        ctx.err("Did you forget to 'git add'?\n");
        throw new ExitError(1);
      }
    }
    return 0;
  }

  /** Files of a tree that the index lacks take part as if they were still tracked. */
  private overlay(ix: Index, name: BStr): void {
    const { repo } = this.c;
    if (this.stage) throw fatal("options 'ls-files --with-tree' and '-s/-u' cannot be used together");
    const oid = revisions(repo).find(name, { want: "treeish" })?.oid;
    if (oid === undefined) throw fatal(`tree-ish ${name} not found.`);
    const tree = repo.peelTo(oid, "tree");
    if (tree === null) throw fatal(`bad tree-ish ${name}`);
    const all: IndexEntry[] = [];
    listTree(repo, tree, (path, mode, id) => {
      if (!ix.get(path)) all.push(makeEntry(path, mode, id, 1));
    });
    // Conflicts make room for the tree's entries.
    for (const e of ix.entries) all.push(e.stage === 0 ? e : { ...e, stage: 3 });
    ix.replaceAll(all);
  }

  private write(s: BStr): void {
    this.buffer.push(s);
    if (this.buffer.length >= 4096) this.flush();
  }
  private flush(): void {
    if (this.buffer.length) this.c.ctx.out(this.buffer.join(""));
    this.buffer = [];
  }

  private name(path: BStr): BStr {
    const p = this.fullName ? path : this.c.repo.relPath(path);
    return this.nul ? p + "\0" : quotePath(p, this.quoteHigh) + "\n";
  }

  private oid(id: BStr): BStr {
    return this.abbrev === 0 ? id : revisions(this.c.repo).abbrev(id, this.abbrev);
  }

  private showOthers(ix: Index): void {
    const { repo } = this.c;
    const r = listUntracked(repo, ix, {
      collapse: this.directory,
      emptyDirs: this.directory && this.emptyDirs,
      ignored: this.onlyIgnored ? "matching" : "no",
      onlyIgnored: this.onlyIgnored,
      ignore: this.ignore,
      pathspec: this.spec,
    });
    const list = this.onlyIgnored ? r.ignored : r.untracked;
    const conv = this.eol ? new Converter(repo, new Attributes(repo, "checkin", () => ix)) : null;
    const show = (t: string, path: BStr): void => {
      if (this.errorUnmatch) this.spec.matches(path, path.endsWith("/"), this.used);
      let s = this.tag ? t + " " : "";
      if (conv) s += this.eolText(repo, ix, conv, null, path);
      this.write(s + this.name(path));
    };
    if (this.others) for (const p of list) show("?", p);
    if (this.killed) for (const p of list) if (inTheWay(ix, p)) show("K", p);
  }

  private showIndex(repo: Repository, ix: Index, above: BStr): void {
    const needFiles = this.deleted || this.modified || this.eol || this.format !== null;
    const wt = needFiles && repo.workTree !== null ? new WorkTree(repo, () => ix) : null;
    const conv = this.eol || this.format?.includes("eol") ? new Converter(repo, new Attributes(repo, "checkin", () => ix)) : null;
    let last: BStr | null = null;
    for (const e of ix.entries) {
      const path = above + e.path;
      if (this.dedup && last === path) continue;
      if (this.recurse && modeType(e.mode) === "commit" && this.spec.mayContain(path) && isActiveSubmodule(repo, e.path)) {
        const sub = openSubmodule(repo, e.path);
        if (sub) {
          this.showIndex(sub, sub.readIndex(), path + "/");
          continue;
        }
      }
      const isDir = path.endsWith("/");
      const listed = (this.cached || this.stage) && (!this.unmerged || e.stage !== 0);
      // An excluded path still counts as a match for the argument that names it.
      if (!this.spec.empty && !this.spec.matches(path, isDir || modeType(e.mode) === "commit", listed && this.errorUnmatch ? this.used : undefined)) continue;
      if (this.onlyIgnored && !this.ignore!.ignored(path, isDir)) continue;
      const hit = (): void => {
        last = path;
        if (this.errorUnmatch) this.spec.matches(path, isDir, this.used);
      };
      if (listed) {
        this.entry(repo, ix, conv, e, path, e.stage !== 0 ? "M" : e.skipWorktree ? "S" : "H");
        hit();
        if (this.dedup) continue;
      }
      if (!(this.deleted || this.modified) || e.skipWorktree || wt!.isKnown(ix, e)) continue;
      const st = wt!.lstat(e.path);
      if (this.deleted && !st) {
        this.entry(repo, ix, conv, e, path, "R");
        hit();
        if (this.dedup) continue;
      }
      if (this.modified && (!st || this.changed(ix, wt!, e, st))) {
        this.entry(repo, ix, conv, e, path, "C");
        hit();
      }
    }
  }

  private changed(ix: Index, wt: WorkTree, e: IndexEntry, st: Stat): boolean {
    if (e.assumeValid) return false;
    return wt.isModified(ix, e, st);
  }

  private entry(repo: Repository, ix: Index, conv: Converter | null, e: IndexEntry, path: BStr, tag: string): void {
    if (this.format !== null) {
      this.write(this.expand(this.format, repo, ix, conv, e, path) + (this.nul ? "\0" : "\n"));
    } else {
      let s = "";
      if (this.tag) s = ((this.valid && e.assumeValid) || (this.fsmonitor && e.fsmonitorValid) ? tag.toLowerCase() : tag) + " ";
      if (this.stage) s += `${modeStr(e.mode)} ${this.oid(e.oid)} ${e.stage}\t`;
      if (conv) s += this.eolText(repo, ix, conv, e, e.path);
      this.write(s + this.name(path));
    }
    if (this.debug) {
      const flags = (e.assumeValid ? 0x8000 : 0) | (e.skipWorktree || e.intentToAdd ? 0x4000 : 0) | (e.stage << 12) | (e.skipWorktree ? 0x40000000 : 0) | (e.intentToAdd ? 0x20000000 : 0);
      this.write(
        `  ctime: ${e.ctimeSec}:${e.ctimeNsec}\n  mtime: ${e.mtimeSec}:${e.mtimeNsec}\n  dev: ${e.dev}\tino: ${e.ino}\n` +
        `  uid: ${e.uid}\tgid: ${e.gid}\n  size: ${e.size}\tflags: ${flags.toString(16)}\n`,
      );
    }
  }

  /** While a path is unmerged, our side speaks for it. */
  private indexEol(repo: Repository, ix: Index, e: IndexEntry | null): string {
    if (!e || (e.mode & S_IFMT) !== S_IFREG) return "";
    const from = ix.get(e.path) ?? ix.get(e.path, 2);
    return Converter.eolInfo(from ? repo.blob(from.oid) : EMPTY);
  }
  private fileEol(repo: Repository, path: BStr): string {
    if (repo.workTree === null) return "";
    const st = repo.ctx.fs.lstat(repo.abs(path));
    if (!st || (st.mode & S_IFMT) !== S_IFREG) return "";
    const b = readOrNull(repo.ctx.fs, repo.abs(path));
    return b === null ? "" : Converter.eolInfo(b);
  }
  private eolText(repo: Repository, ix: Index, conv: Converter, e: IndexEntry | null, path: BStr): BStr {
    return `i/${this.indexEol(repo, ix, e).padEnd(5)} w/${this.fileEol(repo, path).padEnd(5)} attr/${conv.eolAttr(path).padEnd(17)}\t`;
  }

  private showUndo(ix: Index): void {
    if (!ix.resolveUndo) return;
    for (const path of [...ix.resolveUndo.keys()].sort()) {
      if (!this.spec.empty && !this.spec.matches(path, false, this.used)) continue;
      const u = ix.resolveUndo.get(path)!;
      for (let i = 0; i < 3; i++) {
        if (!u.modes[i]) continue;
        this.write(`${this.tag ? "U " : ""}${modeStr(u.modes[i]!)} ${this.oid(u.oids[i]!)} ${i + 1}\t${this.name(path)}`);
      }
    }
  }

  private expand(format: BStr, repo: Repository, ix: Index, conv: Converter | null, e: IndexEntry, path: BStr): BStr {
    let out = "";
    let at = 0;
    for (;;) {
      const i = format.indexOf("%", at);
      if (i < 0) return out + format.slice(at);
      out += format.slice(at, i);
      const rest = format.slice(i + 1);
      const hex = /^x([0-9a-fA-F]{2})/.exec(rest);
      if (rest[0] === "%") {
        out += "%";
        at = i + 2;
      } else if (hex) {
        out += String.fromCharCode(parseInt(hex[1]!, 16));
        at = i + 4;
      } else {
        if (rest[0] !== "(") throw fatal(`bad ls-files format: element '${rest}' does not start with '('`);
        const end = rest.indexOf(")");
        if (end < 0) throw fatal(`bad ls-files format: element '${rest}' does not end in ')'`);
        out += this.field(rest.slice(1, end), repo, ix, conv, e, path);
        at = i + end + 2;
      }
    }
  }

  private field(name: BStr, repo: Repository, ix: Index, conv: Converter | null, e: IndexEntry, path: BStr): BStr {
    const type = modeType(e.mode);
    switch (name) {
      case "objectmode":
        return modeStr(e.mode);
      case "objecttype":
        return type;
      case "objectname":
        return this.oid(e.oid);
      case "objectsize":
      case "objectsize:padded": {
        const n = type === "blob" ? String(repo.odb.info(e.oid)!.size) : "-";
        return name === "objectsize" ? n : n.padStart(7);
      }
      case "stage":
        return String(e.stage);
      case "eolinfo:index":
        return this.indexEol(repo, ix, e);
      case "eolinfo:worktree":
        return this.fileEol(repo, e.path);
      case "eolattr":
        return conv!.eolAttr(e.path);
      case "path": {
        const p = this.fullName ? path : this.c.repo.relPath(path);
        return this.nul ? p : quotePath(p, this.quoteHigh);
      }
      default:
        throw fatal(`bad ls-files format: %(${name})`);
    }
  }
}

/** Whether an untracked path must go before all tracked files can be written. */
function inTheWay(ix: Index, path: BStr): boolean {
  const p = path.endsWith("/") ? path.slice(0, -1) : path;
  for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) if (ix.has(p.slice(0, i))) return true;
  return ix.has(p) || ix.hasDir(p);
}
