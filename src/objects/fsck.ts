import { ConfigSyntaxError, parseConfig, type RawEntry } from "../config/config.js";
import { isValidRefName } from "../refs/names.js";
import { checkSubmoduleUrl, looksLikeOption } from "../submodule/url.js";
import { validSubmoduleName } from "../submodule/modules.js";
import { bin, trimBytes, type BStr } from "../util/bytes.js";
import { DOT_GITATTRIBUTES, DOT_GITIGNORE, DOT_GITMODULES, DOT_MAILMAP, isDotName, isHfsDotGit, isNtfsDotGit } from "../util/dotgit.js";
import { fatal } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import type { FileSystem } from "../platform/types.js";
import type { HashAlgo, ObjectType, Oid } from "./hash.js";
import { isObjectType, isOid } from "./hash.js";

/** Checks on the contents of single objects, as described by git-fsck(1). */

export type Severity = "fatal" | "error" | "warn" | "info" | "ignore";

const LEVELS = {
  badDate: "error", badDateOverflow: "error", badEmail: "error", badFilemode: "info", badGpgsig: "error",
  badHeadTarget: "error", badHeaderContinuation: "error", badName: "error", badObjectSha1: "error",
  badPackedRefEntry: "error", badPackedRefHeader: "error", badParentSha1: "error", badRefContent: "error",
  badRefFiletype: "error", badRefName: "error", badRefOid: "error", badReferentName: "error",
  badReftableTableName: "warn", badTagName: "info", badTimezone: "error", badTree: "error", badTreeSha1: "error",
  badType: "error", duplicateEntries: "error", emptyName: "warn", emptyPackedRefsFile: "info",
  extraHeaderEntry: "ignore", fullPathname: "warn", gitattributesBlob: "error", gitattributesLarge: "error",
  gitattributesLineLength: "error", gitattributesMissing: "error", gitattributesSymlink: "info",
  gitignoreSymlink: "info", gitmodulesBlob: "error", gitmodulesLarge: "error", gitmodulesMissing: "error",
  gitmodulesName: "error", gitmodulesParse: "info", gitmodulesPath: "error", gitmodulesSymlink: "error",
  gitmodulesUpdate: "error", gitmodulesUrl: "error", hasDot: "warn", hasDotdot: "warn", hasDotgit: "warn",
  largePathname: "warn", mailmapSymlink: "info", missingAuthor: "error", missingCommitter: "error",
  missingEmail: "error", missingNameBeforeEmail: "error", missingObject: "error", missingSpaceBeforeDate: "error",
  missingSpaceBeforeEmail: "error", missingTag: "error", missingTagEntry: "error", missingTaggerEntry: "info",
  missingTree: "error", missingType: "error", missingTypeEntry: "error", multipleAuthors: "error",
  nulInCommit: "warn", nulInHeader: "fatal", nullSha1: "warn", packedRefEntryNotTerminated: "error",
  packedRefUnsorted: "error", refMissingNewline: "info", symlinkRef: "info", symrefTargetIsNotARef: "info",
  trailingRefContent: "info", treeNotSorted: "error", unknownType: "error", unterminatedHeader: "fatal",
  zeroPaddedDate: "error", zeroPaddedFilemode: "warn",
} as const satisfies Record<string, Severity>;
export type FsckId = keyof typeof LEVELS;

const BY_LOWER = new Map<string, FsckId>(Object.keys(LEVELS).map((k) => [k.toLowerCase(), k as FsckId]));
export function isFsckId(name: string): boolean {
  return BY_LOWER.has(name.toLowerCase());
}

export const ATTR_MAX_LINE = 2048;
export const ATTR_MAX_FILE = 100 << 20;

export class FsckOptions {
  /** Warnings count as errors. */
  strict = false;
  readonly skip = new Set<Oid>();
  maxPathname = 4096;
  private readonly levels = new Map<FsckId, Severity>();

  /** Set the severity of one kind of message, e.g. ("missingEmail", "ignore"). */
  set(name: BStr, value: BStr): void {
    const id = BY_LOWER.get(name.toLowerCase());
    if (!id) throw fatal(`Unhandled message id: ${name}`);
    if (id === "largePathname") {
      const colon = value.indexOf(":");
      if (colon >= 0) {
        const n = value.slice(colon + 1);
        if (!/^\d+$/.test(n)) throw fatal(`unable to parse max tree entry len: ${n}`);
        this.maxPathname = Number(n);
        value = value.slice(0, colon);
      }
    }
    if (value !== "error" && value !== "warn" && value !== "ignore") throw fatal(`Unknown fsck message type: '${value}'`);
    if (LEVELS[id] === "fatal" && value !== "error") throw fatal(`Cannot demote ${name} to ${value}`);
    this.levels.set(id, value);
  }

  /** "id=severity" pairs separated by commas, spaces or "|"; the file of `skiplist=<file>` is handed to `loadSkip`. */
  setMany(list: BStr, loadSkip: (path: BStr) => void): void {
    for (const item of list.split(/[ ,|]+/)) {
      if (item === "") continue;
      const eq = item.search(/[=:]/);
      const name = (eq < 0 ? item : item.slice(0, eq)).toLowerCase();
      if (name === "skiplist") {
        if (eq < 0) throw fatal("skiplist requires a path");
        loadSkip(item.slice(eq + 1));
        continue;
      }
      if (eq < 0) throw fatal(`Missing '=': '${name}'`);
      this.set(name, item.slice(eq + 1));
    }
  }

  loadSkipFile(fs: FileSystem, path: BStr, shown: BStr, algo: HashAlgo): void {
    const text = readText(fs, path);
    if (text === null) throw fatal(`could not open object name list: ${shown}`);
    for (const raw of text.split("\n")) {
      const line = trimBytes(raw.replace(/#.*/s, ""));
      if (line === "") continue;
      if (!isOid(line, algo)) throw fatal(`invalid object name: ${line}`);
      this.skip.add(line);
    }
  }

  level(id: FsckId): Severity {
    const l = LEVELS[id];
    return this.levels.get(id) ?? (this.strict && l === "warn" ? "error" : l);
  }
}

/** Receives a problem; its severity is never "ignore". Return true to count it as a failure. */
export type FsckReport = (p: { oid: Oid; type: ObjectType; id: FsckId; severity: "error" | "warn"; message: BStr }) => boolean;

const SPACE = 32;
const ZERO = 48;

export class Fsck {
  private readonly modules = new Set<Oid>();
  private readonly attributes = new Set<Oid>();
  private readonly modulesDone = new Set<Oid>();
  private readonly attributesDone = new Set<Oid>();

  constructor(
    readonly algo: HashAlgo,
    readonly options: FsckOptions,
    private readonly tell: FsckReport,
    /** Receives parser complaints, such as "too-short tree object". */
    private readonly note: (message: BStr) => void = () => {},
  ) {}

  private report(oid: Oid, type: ObjectType, id: FsckId, message: BStr): boolean {
    if (this.options.skip.has(oid)) return false;
    const l = this.options.level(id);
    if (l === "ignore") return false;
    return this.tell({ oid, type, id, severity: l === "warn" || l === "info" ? "warn" : "error", message: `${id}: ${message}` });
  }

  /** Check one object. Returns whether something was wrong enough to count. */
  object(type: ObjectType, data: Uint8Array, oid: Oid): boolean {
    switch (type) {
      case "blob": return this.blob(data, oid);
      case "tree": return this.tree(data, oid);
      case "commit": return this.commit(data, oid);
      case "tag": return this.tag(data, oid);
    }
  }

  // ---- commits and tags

  /** The header block must end in a newline and hold no NUL. */
  private headers(s: BStr, oid: Oid, type: ObjectType): boolean {
    const end = s.indexOf("\n\n");
    const nul = s.indexOf("\0");
    if (nul >= 0 && (end < 0 || nul < end)) return this.report(oid, type, "nulInHeader", `unterminated header: NUL at offset ${nul}`);
    // Commits and tags without a message need no blank line.
    if (end >= 0 || s.endsWith("\n")) return false;
    return this.report(oid, type, "unterminatedHeader", "unterminated header");
  }

  private person(s: BStr, at: number, oid: Oid, type: ObjectType): boolean {
    const bad = (id: FsckId, what: string): boolean => this.report(oid, type, id, `invalid author/committer line - ${what}`);
    let end = s.indexOf("\n", at);
    if (end < 0) end = s.length;
    const line = s.slice(at, end);
    if (line[0] === "<") return bad("missingNameBeforeEmail", "missing space before email");
    let i = line.search(/[<>]/);
    if (i < 0) return bad("missingEmail", "missing email");
    if (line[i] === ">") return bad("badName", "bad name");
    if (line[i - 1] !== " ") return bad("missingSpaceBeforeEmail", "missing space before email");
    const close = line.slice(i + 1).search(/[<>]/);
    if (close < 0 || line[i + 1 + close] !== ">") return bad("badEmail", "bad email");
    i += close + 2;
    if (line[i] !== " ") return bad("missingSpaceBeforeDate", "missing space before date");
    i++;
    while (line[i] === " " || line[i] === "\t") i++;
    if (!/[0-9]/.test(line[i] ?? "")) return bad("badDate", "bad date");
    if (line[i] === "0" && line[i + 1] !== " ") return bad("zeroPaddedDate", "zero-padded date");
    const digits = /^\d+/.exec(line.slice(i))![0];
    if (digits.length > 19 || BigInt(digits) > 0x7fffffffffffffffn) return bad("badDateOverflow", "date causes integer overflow");
    i += digits.length;
    if (line[i] !== " ") return bad("badDate", "bad date");
    if (!/^[+-]\d{4}$/.test(line.slice(i + 1))) return bad("badTimezone", "bad time zone");
    return false;
  }

  /** Length of an object id followed by a newline at `at`, or -1. */
  private idLine(s: BStr, at: number): boolean {
    const { hexsz } = this.algo;
    return s[at + hexsz] === "\n" && /^[0-9a-fA-F]+$/.test(s.slice(at, at + hexsz));
  }
  private static nextLine(s: BStr, at: number): number {
    const nl = s.indexOf("\n", at);
    return nl < 0 ? s.length : nl + 1;
  }

  private commit(data: Uint8Array, oid: Oid): boolean {
    const s = bin(data);
    const type = "commit";
    if (this.headers(s, oid, type)) return true;
    let at = 0;
    if (!s.startsWith("tree ")) return this.report(oid, type, "missingTree", "invalid format - expected 'tree' line");
    at = 5;
    if (!this.idLine(s, at) && this.report(oid, type, "badTreeSha1", "invalid 'tree' line format - bad sha1")) return true;
    at = Fsck.nextLine(s, at);
    while (s.startsWith("parent ", at)) {
      if (!this.idLine(s, at + 7) && this.report(oid, type, "badParentSha1", "invalid 'parent' line format - bad sha1")) return true;
      at = Fsck.nextLine(s, at);
    }
    let authors = 0;
    while (s.startsWith("author ", at)) {
      authors++;
      if (this.person(s, at + 7, oid, type)) return true;
      at = Fsck.nextLine(s, at);
    }
    let bad = false;
    if (authors < 1) bad = this.report(oid, type, "missingAuthor", "invalid format - expected 'author' line");
    else if (authors > 1) bad = this.report(oid, type, "multipleAuthors", "invalid format - multiple 'author' lines");
    if (bad) return true;
    if (!s.startsWith("committer ", at)) return this.report(oid, type, "missingCommitter", "invalid format - expected 'committer' line");
    if (this.person(s, at + 10, oid, type)) return true;
    if (s.includes("\0")) return this.report(oid, type, "nulInCommit", "NUL byte in the commit object body");
    return false;
  }

  /** What a tag points at, when the header is sound enough to tell. */
  tagTarget: { oid: Oid; type: ObjectType } | null = null;

  private tag(data: Uint8Array, oid: Oid): boolean {
    const s = bin(data);
    const type = "tag";
    const { hexsz } = this.algo;
    this.tagTarget = null;
    if (this.headers(s, oid, type)) return true;
    if (!s.startsWith("object ")) return this.report(oid, type, "missingObject", "invalid format - expected 'object' line");
    if (!this.idLine(s, 7) && this.report(oid, type, "badObjectSha1", "invalid 'object' line format - bad sha1")) return true;
    const target = s.slice(7, 7 + hexsz);
    let at = Fsck.nextLine(s, 7);
    if (!s.startsWith("type ", at)) return this.report(oid, type, "missingTypeEntry", "invalid format - expected 'type' line");
    let nl = s.indexOf("\n", at);
    if (nl < 0) return this.report(oid, type, "missingType", "invalid format - unexpected end after 'type' line");
    const kind = s.slice(at + 5, nl);
    const known = isObjectType(kind);
    if (known) this.tagTarget = { oid: target, type: kind };
    else if (this.report(oid, type, "badType", "invalid 'type' value")) return true;
    at = nl + 1;
    if (!s.startsWith("tag ", at)) return this.report(oid, type, "missingTagEntry", "invalid format - expected 'tag' line");
    nl = s.indexOf("\n", at);
    if (nl < 0) return this.report(oid, type, "missingTag", "invalid format - unexpected end after 'type' line");
    const name = s.slice(at + 4, nl);
    if (!isValidRefName("refs/tags/" + name) && this.report(oid, type, "badTagName", `invalid 'tag' name: ${name}`)) return true;
    at = nl + 1;
    let bad = false;
    if (!s.startsWith("tagger ", at)) {
      // Early tags lack it.
      if (this.report(oid, type, "missingTaggerEntry", "invalid format - expected 'tagger' line")) return true;
    } else {
      bad = this.person(s, at + 7, oid, type);
      at = Fsck.nextLine(s, at);
    }
    if (s.startsWith("gpgsig ", at) || s.startsWith("gpgsig-sha256 ", at)) {
      nl = s.indexOf("\n", at);
      if (nl < 0) return this.report(oid, type, "badGpgsig", "invalid format - unexpected end after 'gpgsig' or 'gpgsig-sha256' line");
      at = nl + 1;
      while (s[at] === " ") {
        nl = s.indexOf("\n", at);
        if (nl < 0) return this.report(oid, type, "badHeaderContinuation", "invalid format - unexpected end in 'gpgsig' or 'gpgsig-sha256' continuation line");
        at = nl + 1;
      }
    }
    // With extra headers only their own severity counts, whatever the tagger line is like.
    if (at < s.length && s[at] !== "\n") return this.report(oid, type, "extraHeaderEntry", "invalid format - extra header(s) after 'tagger'");
    return bad;
  }

  // ---- trees

  private tree(b: Uint8Array, oid: Oid): boolean {
    const { rawsz } = this.algo;
    const { maxPathname, strict } = this.options;
    const seen = new Set<FsckId>();
    let at = 0;
    const n = b.length;
    let bad = false;
    type Entry = { mode: number; name: BStr; dir: boolean };
    let prev: Entry | null = null;
    let pending: Entry | null = null;
    const files: BStr[] = [];
    // Mode and order count only once the next entry has been read.
    const settle = (): void => {
      if (!pending) return;
      const { mode, name, dir } = pending;
      switch (mode) {
        case 0o100755: case 0o100644: case 0o120000: case 0o040000: case 0o160000: break;
        case 0o100664:
          // Written by very old versions.
          if (!strict) break;
        default: seen.add("badFilemode");
      }

      if (prev) {
        if (prev.name === name) seen.add("duplicateEntries");
        else if (!inOrder(prev, pending)) seen.add("treeNotSorted");
      }
      // "a", "a.b", "a/": the file and the directory clash without being neighbours.
      while (files.length && !name.startsWith(files[files.length - 1]!)) files.pop();
      if (dir) {
        if (files.includes(name)) seen.add("duplicateEntries");
      } else files.push(name);
      prev = pending;
      pending = null;
    };
    while (at < n) {
      const start = at;
      let mode = 0;
      let broken = "";
      if (n - at < rawsz + 3 || b[n - rawsz - 1] !== 0) broken = "too-short tree object";
      else {
        if (b[at] === SPACE) broken = "malformed mode in tree entry";
        while (!broken && b[at] !== SPACE) {
          const c = b[at++]!;
          if (c < ZERO || c > 55) broken = "malformed mode in tree entry";
          mode = mode * 8 + (c - ZERO);
        }
      }
      const nul = broken ? -1 : b.indexOf(0, at + 1);
      if (!broken && nul === at + 1) broken = "empty filename in tree entry";
      if (!broken && nul + 1 + rawsz > n) broken = "too-short tree file";
      if (broken) {
        this.note(broken);
        bad = this.report(oid, "tree", "badTree", "cannot be parsed as a tree") || bad;
        pending = null;
        break;
      }
      settle();
      const name = bin(b, at + 1, nul);
      const idAt = nul + 1;
      at = idAt + rawsz;
      const kind = mode & 0o170000;
      const dir = kind === 0o040000;

      let zero = true;
      for (let i = idAt; i < at; i++) {
        if (b[i] !== 0) {
          zero = false;
          break;
        }
      }
      if (zero) seen.add("nullSha1");
      if (name.includes("/")) seen.add("fullPathname");
      if (name === ".") seen.add("hasDot");
      if (name === "..") seen.add("hasDotdot");
      if (isHfsDotGit(name) || isNtfsDotGit(name)) seen.add("hasDotgit");
      if (b[start] === ZERO) seen.add("zeroPaddedFilemode");
      if (name.length > maxPathname) seen.add("largePathname");
      if (this.specialFile(name, kind, b, idAt, oid)) bad = true;

      pending = { mode, name, dir };
    }
    settle();
    for (const [id, text] of TREE_REPORTS) if (seen.has(id)) bad = this.report(oid, "tree", id, text) || bad;
    return bad;
  }

  private specialFile(name: BStr, kind: number, b: Uint8Array, idAt: number, tree: Oid): boolean {
    if (name.length < 6) return false;
    const c = name.charCodeAt(0);
    // Every spelling starts with ".", "g", "m", "~" or an invisible character.
    if (c !== 46 && c !== 103 && c !== 71 && c !== 109 && c !== 77 && c !== 126 && c < 128) return false;
    let bad = false;
    const link = kind === 0o120000;
    if (isDotName(name, DOT_GITMODULES)) {
      if (link) bad = this.report(tree, "tree", "gitmodulesSymlink", ".gitmodules is a symbolic link");
      else this.modules.add(hexAt(b, idAt, this.algo.rawsz));
    }
    if (isDotName(name, DOT_GITATTRIBUTES)) {
      if (link) bad = this.report(tree, "tree", "gitattributesSymlink", ".gitattributes is a symlink") || bad;
      else this.attributes.add(hexAt(b, idAt, this.algo.rawsz));
    }
    if (link) {
      if (isDotName(name, DOT_GITIGNORE)) bad = this.report(tree, "tree", "gitignoreSymlink", ".gitignore is a symlink") || bad;
      if (isDotName(name, DOT_MAILMAP)) bad = this.report(tree, "tree", "mailmapSymlink", ".mailmap is a symlink") || bad;
    }
    return bad;
  }

  // ---- blobs that git itself reads

  private blob(data: Uint8Array, oid: Oid): boolean {
    let bad = false;
    if (this.modules.has(oid)) bad = this.checkModules(data, oid);
    if (this.attributes.has(oid)) bad = this.checkAttributes(data, oid) || bad;
    return bad;
  }

  private checkModules(data: Uint8Array, oid: Oid): boolean {
    this.modulesDone.add(oid);
    let bad = false;
    const say = (id: FsckId, m: BStr): void => {
      bad = this.report(oid, "blob", id, m) || bad;
    };
    const entries: RawEntry[] = [];
    let broken = false;
    try {
      parseConfig(bin(data), entries);
    } catch (e) {
      if (!(e instanceof ConfigSyntaxError)) throw e;
      broken = true;
    }
    for (const e of entries) {
      const m = /^submodule\.([^]*)\.([^.]*)$/.exec(e.key);
      if (!m) continue;
      const [, name, key] = m as unknown as [string, BStr, BStr];
      if (!validSubmoduleName(name)) say("gitmodulesName", `disallowed submodule name: ${name}`);
      if (e.value === null) continue;
      if (key === "url" && !checkSubmoduleUrl(e.value)) say("gitmodulesUrl", `disallowed submodule url: ${e.value}`);
      if (key === "path" && looksLikeOption(e.value)) say("gitmodulesPath", `disallowed submodule path: ${e.value}`);
      if (key === "update" && e.value[0] === "!") say("gitmodulesUpdate", `disallowed submodule update setting: ${e.value}`);
    }
    if (broken) say("gitmodulesParse", "could not parse gitmodules blob");
    return bad;
  }

  private checkAttributes(data: Uint8Array, oid: Oid): boolean {
    this.attributesDone.add(oid);
    if (data.length > ATTR_MAX_FILE) return this.report(oid, "blob", "gitattributesLarge", ".gitattributes too large to parse");
    let at = 0;
    while (at < data.length) {
      let nl = data.indexOf(10, at);
      if (nl < 0) nl = data.length;
      if (nl - at >= ATTR_MAX_LINE) return this.report(oid, "blob", "gitattributesLineLength", ".gitattributes has too long lines to parse");
      at = nl + 1;
    }
    return false;
  }

  /** Blobs named by trees that did not pass through `object`. Returns whether any was bad. */
  finish(read: (oid: Oid) => { type: ObjectType; data: Uint8Array } | null, promised: (oid: Oid) => boolean = () => false): boolean {
    let bad = false;
    const run = (want: Set<Oid>, done: Set<Oid>, missing: FsckId, notBlob: FsckId, name: BStr, check: (d: Uint8Array, o: Oid) => boolean): void => {
      for (const oid of want) {
        if (done.has(oid)) continue;
        const o = read(oid);
        if (!o) {
          if (!promised(oid)) bad = this.report(oid, "blob", missing, `unable to read ${name} blob`) || bad;
        } else if (o.type === "blob") bad = check(o.data, oid) || bad;
        else bad = this.report(oid, o.type, notBlob, `non-blob found at ${name}`) || bad;
      }
      want.clear();
      done.clear();
    };
    run(this.modules, this.modulesDone, "gitmodulesMissing", "gitmodulesBlob", ".gitmodules", (d, o) => this.checkModules(d, o));
    run(this.attributes, this.attributesDone, "gitattributesMissing", "gitattributesBlob", ".gitattributes", (d, o) => this.checkAttributes(d, o));
    return bad;
  }

  /** Whether `finish` has anything left to read. */
  hasQueued(): boolean {
    return this.pendingModules().length > 0 || [...this.attributes].some((o) => !this.attributesDone.has(o));
  }
  /** Take these from somebody else. */
  expectModules(oids: Iterable<Oid>): void {
    for (const o of oids) this.modules.add(o);
  }
  /** Leave these to somebody else. */
  forget(oids: readonly Oid[]): void {
    for (const o of oids) this.modules.delete(o);
  }

  /** .gitmodules blobs seen in trees that were not checked yet. */
  pendingModules(): Oid[] {
    return [...this.modules].filter((o) => !this.modulesDone.has(o));
  }
}

/** Directories sort as if their name ended in "/". */
function inOrder(a: { name: BStr; dir: boolean }, b: { name: BStr; dir: boolean }): boolean {
  const n = Math.min(a.name.length, b.name.length);
  const x = a.name.slice(0, n);
  const y = b.name.slice(0, n);
  if (x !== y) return x < y;
  return (a.name[n] ?? (a.dir ? "/" : "")) < (b.name[n] ?? (b.dir ? "/" : ""));
}

const TREE_REPORTS: readonly [FsckId, BStr][] = [
  ["nullSha1", "contains entries pointing to null sha1"],
  ["fullPathname", "contains full pathnames"],
  ["emptyName", "contains empty pathname"],
  ["hasDot", "contains '.'"],
  ["hasDotdot", "contains '..'"],
  ["hasDotgit", "contains '.git'"],
  ["zeroPaddedFilemode", "contains zero-padded file modes"],
  ["badFilemode", "contains bad file modes"],
  ["duplicateEntries", "contains duplicate file entries"],
  ["treeNotSorted", "not properly sorted"],
  ["largePathname", "contains excessively large pathname"],
];

function hexAt(b: Uint8Array, at: number, n: number): Oid {
  let s = "";
  for (let i = at; i < at + n; i++) s += b[i]!.toString(16).padStart(2, "0");
  return s;
}
