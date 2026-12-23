import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { MODE_EXEC, MODE_FILE, MODE_GITLINK, MODE_LINK, MODE_TREE, modeStr, modeType } from "../objects/tree.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { PathRules } from "../util/path-safety.js";
import { quotePath, unquoteC } from "../util/quote.js";
import type { ObjectSink } from "./sink.js";
import type { CommandStream } from "./stream.js";
import { TreeNode, type WorkingTree } from "./tree.js";

const MODES: Record<string, number> = {
  "644": MODE_FILE, "100644": MODE_FILE, "755": MODE_EXEC, "100755": MODE_EXEC, "120000": MODE_LINK, "160000": MODE_GITLINK, "40000": MODE_TREE,
};

/** How the commands below find the objects they name. */
export interface Lookup {
  /** Object behind ":<number>"; `rest` is what follows the blank after it. */
  mark(text: BStr): { oid: Oid; rest: BStr };
  /** Object name of a submodule commit in this repository's terms. */
  submodule(text: BStr): { oid: Oid; rest: BStr } | null;
}

/** The file changes of a commit. */
export class Changes {
  private readonly rules: PathRules;
  /** Different names in the paths so far. */
  readonly names = new Set<BStr>();

  constructor(
    private readonly repo: Repository,
    private readonly stream: CommandStream,
    private readonly sink: ObjectSink,
    private readonly lookup: Lookup,
  ) {
    this.rules = new PathRules(repo.config);
  }

  // ---- parts of a command

  /** The object of a command, and what comes after the blank behind it. Null stands for data that follows. */
  dataref(text: BStr): { oid: Oid | null; rest: BStr } {
    const { line } = this.stream;
    if (text.startsWith(":")) return this.lookup.mark(text);
    if (text.startsWith("inline ")) return { oid: null, rest: text.slice(7) };
    const oid = this.hex(text);
    if (oid === null) throw fatal(`invalid dataref: ${line}`);
    const rest = text.slice(oid.length);
    if (!rest.startsWith(" ")) throw fatal(`missing space after SHA1: ${line}`);
    return { oid, rest: rest.slice(1) };
  }

  /** A full object name at the start of the text. */
  hex(text: BStr): Oid | null {
    const oid = text.slice(0, this.repo.algo.hexsz).toLowerCase();
    return oid.length === this.repo.algo.hexsz && /^[0-9a-f]+$/.test(oid) ? oid : null;
  }

  private quoted(text: BStr, what: string): { path: BStr; rest: BStr } {
    const q = unquoteC(text);
    if (!q) throw fatal(`invalid ${what}: ${this.stream.line}`);
    if (q.value.includes("\0")) throw fatal(`NUL in ${what}: ${this.stream.line}`);
    return { path: q.value, rest: text.slice(q.end) };
  }

  /** A path that ends the line. */
  lastPath(text: BStr, what = "path"): BStr {
    if (!text.startsWith('"')) return text;
    const { path, rest } = this.quoted(text, what);
    if (rest !== "") throw fatal(`garbage after ${what}: ${this.stream.line}`);
    return path;
  }

  private firstPath(text: BStr): { path: BStr; rest: BStr } {
    const space = text.indexOf(" ");
    const p = text.startsWith('"') ? this.quoted(text, "source") : { path: text.slice(0, Math.max(space, 0)), rest: space < 0 ? "" : text.slice(space) };
    if (!p.rest.startsWith(" ")) throw fatal(`missing space after source: ${this.stream.line}`);
    return { path: p.path, rest: p.rest.slice(1) };
  }

  /** The object a file or note is made of: the data that follows, or an existing object of the right type. */
  content(oid: Oid | null, want: ObjectType): Oid {
    if (oid === null) {
      this.stream.next();
      return this.sink.put("blob", this.stream.data());
    }
    const type = this.sink.typeOf(oid);
    if (type === null) throw fatal(`${want} not found: ${this.stream.line}`);
    if (type !== want) throw fatal(`not a ${want} (actually a ${type}): ${this.stream.line}`);
    return oid;
  }

  private put(files: WorkingTree, path: BStr, node: TreeNode): void {
    if (path !== "" && !this.rules.ok(path, node.mode)) throw fatal(`invalid path '${path}'`);
    for (const name of path.split("/")) this.names.add(name);
    files.set(path, node);
  }

  // ---- the commands

  modify(files: WorkingTree, text: BStr): void {
    const { line } = this.stream;
    const space = text.indexOf(" ");
    const mode = space < 0 ? undefined : MODES[text.slice(0, space).replace(/^0+/, "")];
    if (mode === undefined) throw fatal(`corrupt mode: ${line}`);
    const what = text.slice(space + 1);
    const moved = mode === MODE_GITLINK ? this.lookup.submodule(what) : null;
    if (moved && !moved.rest.startsWith(" ")) throw fatal(`missing space after SHA1: ${line}`);
    const { oid, rest } = moved ? { oid: moved.oid, rest: moved.rest.slice(1) } : this.dataref(what);
    const path = this.lastPath(rest);
    if (mode === MODE_TREE && oid === this.repo.algo.emptyTree) {
      files.remove(path);
      return;
    }
    if (mode === MODE_GITLINK) {
      if (oid === null) throw fatal(`Git links cannot be specified 'inline': ${line}`);
      if (what.startsWith(":")) this.content(oid, "commit");
      this.put(files, path, new TreeNode(mode, oid));
      return;
    }
    if (mode === MODE_TREE && oid === null) throw fatal(`directories cannot be specified 'inline': ${line}`);
    this.put(files, path, new TreeNode(mode, this.content(oid, modeType(mode))));
  }

  delete(files: WorkingTree, text: BStr): void {
    files.remove(this.lastPath(text));
  }

  move(files: WorkingTree, text: BStr, keep: boolean): void {
    const { path: from, rest } = this.firstPath(text);
    const to = this.lastPath(rest, "dest");
    const node = keep ? files.get(from)?.copy() : files.remove(from);
    if (!node) throw fatal(`path ${from} not in branch`);
    if (to === "") files.set(to, node);
    else this.put(files, to, node);
  }

  /** Line of output for "ls". */
  static listing(files: WorkingTree, path: BStr): BStr {
    const node = files.get(path);
    if (node?.kids && node.kids.size === 0 && path !== "") return `missing ${quotePath(path)}\n`;
    if (!node) return `missing ${quotePath(path)}\n`;
    return `${modeStr(node.mode)} ${modeType(node.mode)} ${files.store(node)}\t${quotePath(path)}\n`;
  }
}
