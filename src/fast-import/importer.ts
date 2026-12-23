import type { ObjectType, Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import { parseCommitLinks, parseHeaders } from "../objects/commit.js";
import { MODE_FILE } from "../objects/tree.js";
import { isSafeRefName, isValidRefName } from "../refs/names.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { bin, concat, unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { appendText, mkdirs } from "../util/fsutil.js";
import { Branch, Branches } from "./branches.js";
import { Changes } from "./changes.js";
import { readIdentity } from "./identity.js";
import { markNumber, Marks, readMarks, writeMarks } from "./marks.js";
import { countNotes, fanoutFor, notePath, spreadNotes } from "./notes.js";
import { crashReport, statistics } from "./report.js";
import type { Settings } from "./settings.js";
import { admitCommitSignature, keepSignature, readSignatureKind, reviewCommitSignatures, reviewTagSignature, signatureLines, type Signatures } from "./signatures.js";
import { ObjectSink } from "./sink.js";
import { CommandStream } from "./stream.js";
import { TreeNode, WorkingTree } from "./tree.js";

const REFLOG_MESSAGE = "fast-import";

interface Tag {
  name: BStr;
  oid: Oid;
  pack: number | null;
}

/** Runs the commands of one stream. */
export class Importer {
  private readonly stream: CommandStream;
  private readonly marks = new Marks();
  private readonly sink: ObjectSink;
  private readonly branches: Branches;
  private readonly changes: Changes;
  private tags: Tag[] = [];
  private readonly submodules = new Map<Oid, Oid>();
  /** Packs that were kept so far. */
  private packs = 0;
  /** The first command that is not about settings has been seen. */
  private begun = false;
  /** The marks of earlier runs have been read, so that the file may be replaced. */
  private marksRead = false;
  private failed = false;

  constructor(
    private readonly repo: Repository,
    private readonly settings: Settings,
    private readonly unsafe: boolean,
    /** Applies the settings that go before those of the stream. */
    private readonly override: () => void,
  ) {
    const { config } = repo;
    this.stream = new CommandStream(repo.ctx.stdin);
    const level = config.int("pack.compression") ?? config.int("core.compression") ?? -1;
    this.sink = new ObjectSink(repo, settings, level, (path) => this.packDone(path));
    this.branches = new Branches(
      () => settings.activeBranches,
      (b) => this.loadFiles(b),
    );
    this.changes = new Changes(repo, this.stream, this.sink, {
      mark: (text) => this.firstMark(text),
      submodule: (text) => this.movedSubmodule(text),
    });
  }

  private get nullOid(): Oid {
    return this.repo.algo.nullOid;
  }

  /** Run to the end. Returns the status of the command. */
  run(): number {
    let finished = false;
    while (!finished && this.stream.next()) finished = this.command();
    this.begin();
    if (!finished && this.settings.needDone) throw fatal("stream ends early");
    this.save();
    if (this.settings.statistics) this.repo.ctx.err(statistics(this.sink, this.branches, this.marks, this.changes.names.size));
    return this.failed ? 1 : 0;
  }

  /** Save the objects and write down where the stream stopped. */
  crash(message: BStr): void {
    const { ctx } = this.repo;
    const shown = this.repo.shownGitPath(`fast_import_crash_${ctx.platform.pid()}`);
    ctx.err(`fast-import: dumping crash report to ${shown}\n`);
    this.sink.finish();
    const { exportMarks } = this.settings;
    const report = crashReport(ctx, {
      message, recent: this.stream.recent, branches: this.branches, tags: this.tags, marks: this.marks, exportedTo: exportMarks?.shown ?? null, nullOid: this.nullOid,
    });
    ctx.fs.writeFile(this.repo.gitPath(`fast_import_crash_${ctx.platform.pid()}`), unbin(report));
    this.saveMarks();
  }

  // ---- commands

  /** Returns true when the stream says that it is done. */
  private command(): boolean {
    const { stream, settings } = this;
    const { line } = stream;
    const feature = stream.after("feature ");
    if (feature !== null) {
      if (this.begun) throw fatal(`got feature command '${feature}' after data command`);
      if (!settings.feature(feature, this.unsafe)) throw fatal(`this version of fast-import does not support feature ${feature}.`);
      return false;
    }
    const option = stream.after("option git ");
    if (option !== null) {
      if (this.begun) throw fatal(`got option command '${option}' after data command`);
      if (!settings.option(option, this.unsafe)) throw fatal(`this version of fast-import does not support option: ${option}`);
      return false;
    }
    if (line.startsWith("option ")) return false;
    this.begin();
    if (line === "done") return true;
    const space = line.indexOf(" ");
    const rest = line.slice(space + 1);
    switch (space < 0 ? line : line.slice(0, space + 1)) {
      case "blob": this.blob(); break;
      case "commit ": this.commit(rest); break;
      case "tag ": this.tag(rest); break;
      case "reset ": this.reset(rest); break;
      case "alias": this.alias(); break;
      case "ls ": this.ls(rest, null); break;
      case "cat-blob ": this.catBlob(rest); break;
      case "get-mark ": this.getMark(rest); break;
      case "checkpoint":
        this.save();
        stream.skipBlank();
        break;
      case "progress ":
        this.repo.ctx.out(line + "\n");
        this.repo.ctx.stdout.flush();
        stream.skipBlank();
        break;
      default: throw fatal(`unsupported command: ${line}`);
    }
    return false;
  }

  /** Settings are complete once there is something to import, or nothing at all. */
  private begin(): void {
    if (this.begun) return;
    this.begun = true;
    this.override();
    const { settings } = this;
    const { ctx } = this.repo;
    for (const f of settings.importMarks) {
      for (const { mark, oid, line } of readMarks(ctx, f)) {
        if (oid.length !== this.repo.algo.hexsz) throw fatal(`corrupt mark line: ${line}`);
        if (this.sink.typeOf(oid) === null) throw fatal(`object not found: ${oid}`);
        this.marks.set(mark, oid);
      }
    }
    this.marksRead = true;
    this.readSubmodules();
    const { packEdges } = settings;
    if (packEdges !== null) {
      try {
        appendText(ctx.fs, ctx.abs(packEdges), "");
      } catch (e) {
        throw fatal(`could not open '${packEdges}' for writing: ${strerror(e)}`);
      }
    }
  }

  private readSubmodules(): void {
    const { submodulesFrom, submodulesTo } = this.settings;
    const to = new Map(Array.from(submodulesTo, ([name, file]) => [name, new Map(Array.from(readMarks(this.repo.ctx, file), (m) => [m.mark, m.oid]))]));
    for (const [name, file] of submodulesFrom) {
      const from = [...readMarks(this.repo.ctx, file)];
      const target = to.get(name);
      if (!target) throw fatal(`missing to marks for submodule '${name}'`);
      for (const m of from) this.submodules.set(m.oid, target.get(m.mark) ?? `:${m.mark}`);
    }
  }

  private blob(): void {
    this.stream.next();
    const mark = this.mark();
    this.stream.take("original-oid ");
    this.marks.set(mark, this.sink.put("blob", this.stream.data()));
  }

  /** The "mark" line of a command, which may be missing. */
  private mark(): BStr {
    const text = this.stream.take("mark :");
    return (text === null ? null : markNumber(text).mark) ?? "0";
  }

  private alias(): void {
    this.stream.next();
    const mark = this.mark();
    if (mark === "0") throw fatal(`expected 'mark' command, got ${this.stream.line}`);
    const to = this.stream.after("to ");
    if (to === null) throw fatal(`expected 'to' command, got ${this.stream.line}`);
    const oid = this.commitish(to).oid;
    if (oid === null) throw fatal(`can't give a mark to an empty branch: ${to}`);
    this.marks.set(mark, oid);
    this.nextUnlessBlank();
  }

  /** Go past the command and the empty line that may end it. */
  private nextUnlessBlank(): void {
    if (this.stream.next() && this.stream.line !== "") this.stream.hold();
  }

  // ---- finding objects

  private marked(mark: BStr): Oid {
    const oid = this.marks.find(mark);
    if (oid === null) throw fatal(`mark :${mark} not declared`);
    return oid;
  }

  private readMark(text: BStr): { mark: BStr; rest: BStr } {
    const { mark, rest } = markNumber(text.slice(1));
    if (mark === null) throw fatal(`no value after ':' in mark: ${this.stream.line}`);
    return { mark, rest };
  }

  /** ":<number>" at the start of the text, and what comes after the blank behind it. */
  private firstMark(text: BStr): { oid: Oid; rest: BStr } {
    const { mark, rest } = this.readMark(text);
    if (!rest.startsWith(" ")) throw fatal(`missing space after mark: ${this.stream.line}`);
    return { oid: this.marked(mark), rest: rest.slice(1) };
  }

  /** The object behind a mark that ends the line. */
  private wholeMark(text: BStr): { oid: Oid; mark: BStr } {
    const { mark, rest } = this.readMark(text);
    if (rest !== "") throw fatal(`garbage after mark: ${this.stream.line}`);
    return { oid: this.marked(mark), mark };
  }

  private movedSubmodule(text: BStr): { oid: Oid; rest: BStr } | null {
    if (this.submodules.size === 0) return null;
    const hex = /^[0-9a-f]+/.exec(text)?.[0] ?? "";
    const oid = this.submodules.get(hex);
    if (oid === undefined) return null;
    if (oid.startsWith(":")) throw fatal(`mark ${oid} not declared`);
    return { oid, rest: text.slice(hex.length) };
  }

  /** An object given by branch, mark or any expression that the repository understands. */
  private object(text: BStr): { oid: Oid | null; branch: Branch | null; mark: BStr | null } {
    const branch = this.branches.find(text);
    if (branch) return { oid: branch.commit, branch, mark: null };
    if (text.startsWith(":")) return { ...this.wholeMark(text), branch: null };
    const oid = this.changes.hex(text);
    if (oid !== null && text.length === oid.length) return { oid, branch: null, mark: null };
    const found = revisions(this.repo).find(text);
    if (!found) throw fatal(`invalid ref name or SHA1 expression: ${text}`);
    return { oid: found.oid, branch: null, mark: null };
  }

  /** The same for something that has to be a commit. Null for a branch without commits. */
  private commitish(text: BStr): { oid: Oid | null; branch: Branch | null } {
    const o = this.object(text);
    if (o.branch || o.oid === null) return o;
    if (o.mark !== null) {
      if (this.sink.typeOf(o.oid) !== "commit") throw fatal(`mark :${o.mark} not a commit`);
      return o;
    }
    if (isNullOid(o.oid)) return { oid: null, branch: null };
    const oid = this.peel(o.oid, "commit");
    if (oid === null) throw fatal(`not a valid commit: ${text}`);
    return { oid, branch: null };
  }

  /** Follow tags, and from commits to trees, until there is an object of this type. */
  private peel(oid: Oid, want: "commit" | "tree"): Oid | null {
    for (;;) {
      const o = this.sink.read(oid);
      if (!o) return null;
      if (o.type === want) return oid;
      if (o.type === "blob" || o.type === "tree") return null;
      const { headers } = parseHeaders(bin(o.data));
      const next = headers.find((h) => h.key === (o.type === "tag" ? "object" : "tree"));
      if (!next || (o.type === "commit" && want === "commit")) return null;
      oid = next.value;
    }
  }

  private treeOf(commit: Oid): Oid {
    const o = this.sink.read(commit);
    if (o?.type !== "commit") throw fatal(`not a valid commit: ${commit}`);
    return parseCommitLinks(o.data, this.repo.algo, commit).tree;
  }

  // ---- branches

  private branchFor(name: BStr): Branch {
    const b = this.branches.find(name);
    if (b) return b;
    if (!isValidRefName(name, { onelevel: true })) throw fatal(`branch name doesn't conform to Git standards: ${name}`);
    return this.branches.add(new Branch(name));
  }

  private loadFiles(b: Branch): WorkingTree {
    const files = new WorkingTree(this.sink, this.repo.algo, b.tree);
    b.fanout = this.holdsNotes(b) ? fanoutFor(countNotes(files, files.root, this.repo.algo.hexsz)) : 0;
    return files;
  }
  private holdsNotes(b: Branch): boolean {
    return b.name.startsWith("refs/notes/");
  }

  private setTip(b: Branch, commit: Oid | null): void {
    b.commit = commit;
    b.tree = commit === null ? null : this.treeOf(commit);
    b.files = null;
  }

  /** "from" of a commit or reset. Returns whether there was one. */
  private from(b: Branch): boolean {
    const text = this.stream.after("from ");
    if (text === null) return false;
    if (text === b.name) throw fatal(`can't create a branch from itself: ${b.name}`);
    const { oid } = this.commitish(text);
    if (oid === null && /^0+$/.test(text)) b.gone = true;
    this.setTip(b, oid);
    this.stream.next();
    return true;
  }

  private reset(name: BStr): void {
    const b = this.branchFor(name);
    this.setTip(b, null);
    this.branches.close(b);
    if (name.startsWith("refs/tags/")) this.tags = this.tags.filter((t) => t.name !== name.slice(10));
    this.stream.next();
    this.from(b);
    if (this.stream.line !== "") this.stream.hold();
  }

  // ---- commits

  private identity(text: BStr): BStr {
    return readIdentity(this.repo.ctx, text, this.settings.dateFormat);
  }

  private commit(name: BStr): void {
    const { stream, repo, settings } = this;
    const b = this.branchFor(name);
    stream.next();
    const mark = this.mark();
    stream.take("original-oid ");
    const line = (what: BStr): BStr | null => {
      const text = stream.after(what);
      if (text === null) return null;
      const id = this.identity(text);
      stream.next();
      return id;
    };
    const author = line("author ");
    const committer = line("committer ");
    if (committer === null) throw fatal("expected committer but didn't get one");
    const signatures: Signatures = new Map();
    for (let kind: BStr | null; (kind = stream.after("gpgsig ")) !== null; ) {
      const algo = readSignatureKind(repo, kind);
      const keep = admitCommitSignature(repo, settings.commits);
      stream.next();
      const text = stream.text();
      if (keep) keepSignature(repo, signatures, algo, text);
      stream.next();
    }
    const encoding = stream.take("encoding ");
    const message = stream.text();
    stream.next();
    this.from(b);
    const parents = b.commit === null ? [] : [b.commit];
    for (let text: BStr | null; (text = stream.after("merge ")) !== null; ) {
      const { oid, branch } = this.commitish(text);
      if (oid === null && !branch) throw fatal(`not a valid commit: ${text}`);
      parents.push(oid ?? this.nullOid);
      stream.next();
    }
    const files = this.branches.open(b);
    this.applyChanges(b, files);
    this.arrangeNotes(b, files);
    b.tree = files.store();
    const head = [`tree ${b.tree}\n`, ...parents.map((p) => `parent ${p}\n`), `author ${author ?? committer}\n`, `committer ${committer}\n`].join("") +
      (encoding === null ? "" : `encoding ${encoding}\n`);
    reviewCommitSignatures(repo, settings.commits, signatures, `${head}\n${message}`, message);
    const { count } = this.sink.tally.commit;
    b.commit = this.sink.put("commit", unbin(`${head}${signatureLines(signatures)}\n${message}`));
    if (this.sink.tally.commit.count > count) b.pack = this.packs;
    b.clock = ++this.branches.clock;
    this.marks.set(mark, b.commit);
  }

  private applyChanges(b: Branch, files: WorkingTree): void {
    const { stream, changes } = this;
    for (;;) {
      const text = stream.line;
      if (text.startsWith("M ")) changes.modify(files, text.slice(2));
      else if (text.startsWith("D ")) changes.delete(files, text.slice(2));
      else if (text.startsWith("R ")) changes.move(files, text.slice(2), false);
      else if (text.startsWith("C ")) changes.move(files, text.slice(2), true);
      else if (text.startsWith("N ")) this.note(b, files, text.slice(2));
      else if (text === "deleteall") files.clear();
      else if (text.startsWith("ls ")) this.ls(text.slice(3), files);
      else if (text.startsWith("cat-blob ")) this.catBlob(text.slice(9));
      else {
        if (text !== "") stream.hold();
        return;
      }
      stream.next();
    }
  }

  private note(b: Branch, files: WorkingTree, text: BStr): void {
    const { oid, rest } = this.changes.dataref(text);
    const about = this.commitish(rest);
    if (about.oid === null) throw fatal(about.branch ? "can't add a note on empty branch." : `not a valid commit: ${rest}`);
    const path = notePath(about.oid, b.fanout);
    if (oid !== null && isNullOid(oid)) files.remove(path);
    else files.set(path, new TreeNode(MODE_FILE, this.changes.content(oid, "blob")));
  }

  /** Spread notes over more or fewer directories when their number asks for it. */
  private arrangeNotes(b: Branch, files: WorkingTree): void {
    if (!this.holdsNotes(b)) return;
    const digits = this.repo.algo.hexsz;
    const fanout = fanoutFor(countNotes(files, files.root, digits));
    if (fanout === b.fanout) return;
    spreadNotes(files, digits, fanout);
    b.fanout = fanout;
  }

  // ---- tags

  private tag(name: BStr): void {
    const { stream, repo } = this;
    stream.next();
    const mark = this.mark();
    const tag: Tag = { name, oid: this.nullOid, pack: null };
    this.tags.push(tag);
    const from = stream.after("from ");
    if (from === null) throw fatal(`expected 'from' command, got '${stream.line}'`);
    const { oid, branch } = this.object(from);
    if (oid === null) throw fatal(branch ? "can't tag an empty branch." : `not a valid object: ${from}`);
    const type: ObjectType | null = this.sink.typeOf(oid);
    if (type === null) throw fatal(`not a valid object: ${from}`);
    stream.next();
    stream.take("original-oid ");
    const who = stream.after("tagger ");
    const tagger = who === null ? null : this.identity(who);
    if (who !== null) stream.next();
    const message = stream.text();
    const head = `object ${oid}\ntype ${type}\ntag ${name}\n${tagger === null ? "" : `tagger ${tagger}\n`}\n`;
    tag.oid = this.sink.put("tag", concat([unbin(head), unbin(reviewTagSignature(repo, this.settings.tags, name, head, message))]));
    tag.pack = this.packs;
    this.marks.set(mark, tag.oid);
  }

  // ---- answers

  private answer(...parts: (BStr | Uint8Array)[]): void {
    const { ctx } = this.repo;
    const fd = this.settings.catBlobFd;
    const out = fd === ctx.stdout.fd || (fd === 1 && ctx.stdout.fd === null) ? ctx.stdout : fd === ctx.stderr.fd ? ctx.stderr : null;
    try {
      for (const p of parts) {
        if (out) out.write(p);
        else ctx.fs.write(fd, typeof p === "string" ? unbin(p) : p);
      }
      out?.flush();
    } catch (e) {
      if (typeof (e as { code?: unknown }).code !== "string") throw e;
      throw fatal(`write to frontend failed: ${strerror(e)}`);
    }
  }

  private getMark(text: BStr): void {
    if (!text.startsWith(":")) throw fatal(`not a mark: ${text}`);
    this.answer(this.wholeMark(text).oid + "\n");
  }

  private catBlob(text: BStr): void {
    let oid: Oid | null;
    if (text.startsWith(":")) ({ oid } = this.wholeMark(text));
    else {
      oid = this.changes.hex(text);
      if (oid === null) throw fatal(`invalid dataref: ${this.stream.line}`);
      if (text.length > oid.length) throw fatal(`garbage after SHA1: ${this.stream.line}`);
    }
    const o = this.sink.read(oid);
    if (!o) {
      this.answer(`${oid} missing\n`);
      return;
    }
    if (o.type !== "blob") throw fatal(`object ${oid} is a ${o.type} but a blob was expected.`);
    this.answer(`${oid} blob ${o.data.length}\n`, o.data, "\n");
  }

  /** Look into the commit being made, or into any commit or tree that is named first. */
  private ls(text: BStr, files: WorkingTree | null): void {
    const { stream, changes } = this;
    if (text.startsWith('"')) {
      if (!files) throw fatal(`not in a commit: ${stream.line}`);
      this.answer(Changes.listing(files, changes.lastPath(text)));
      return;
    }
    const { oid, rest } = this.treeish(text);
    const path = changes.lastPath(rest);
    const tree = this.peel(oid, "tree");
    this.answer(tree === null ? `missing ${path}\n` : Changes.listing(new WorkingTree(this.sink, this.repo.algo, tree), path));
  }

  private treeish(text: BStr): { oid: Oid; rest: BStr } {
    const { line } = this.stream;
    if (text.startsWith(":")) return this.firstMark(text);
    const oid = this.changes.hex(text);
    if (oid === null) throw fatal(`invalid dataref: ${line}`);
    if (text[oid.length] !== " ") throw fatal(`missing space after tree-ish: ${line}`);
    return { oid, rest: text.slice(oid.length + 1) };
  }

  // ---- saving

  private packDone(path: BStr): void {
    const { packEdges } = this.settings;
    if (packEdges !== null) {
      const here = [...[...this.branches].filter((b) => b.pack === this.packs).map((b) => b.commit), ...this.tags.filter((t) => t.pack === this.packs).map((t) => t.oid)];
      appendText(this.repo.ctx.fs, this.repo.ctx.abs(packEdges), `${this.repo.show(path)}:${here.map((o) => ` ${o}`).join("")}\n`);
    }
    this.packs++;
  }

  /** Make everything so far part of the repository. */
  private save(): void {
    const before = this.packs;
    this.sink.finish();
    if (before === this.packs) {
      for (const b of this.branches) if (b.pack === before) b.pack = null;
      for (const t of this.tags) if (t.pack === before) t.pack = null;
    }
    this.saveBranches();
    this.saveTags();
    this.saveMarks();
  }

  private saveBranches(): void {
    const { refs, ctx } = this.repo;
    for (const b of this.branches) {
      try {
        const base = this.repo.replaceBase;
        if (b.commit !== null && b.name === base + b.commit) {
          ctx.warning(`dropping ${b.name} since it would point to itself`);
          refs.delete(b.name);
          continue;
        }
        const old = refs.oid(b.name);
        if (b.commit === null) {
          if (b.gone && (old !== null || !isSafeRefName(b.name))) refs.delete(b.name);
          continue;
        }
        if (old === b.commit) continue;
        if (!this.settings.force && old !== null && !this.fastForward(b, old, b.commit)) continue;
        refs.update(b.name, b.commit, old ?? undefined, { message: REFLOG_MESSAGE });
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        ctx.error(e.message);
        if (b.commit !== null) this.failed = true;
      }
    }
  }

  private fastForward(b: Branch, old: Oid, now: Oid): boolean {
    const { ctx } = this.repo;
    const before = this.repo.peelTo(old, "commit");
    const after = this.repo.peelTo(now, "commit");
    if (before === null || after === null) {
      ctx.error(`Branch ${b.name} is missing commits.`);
      this.failed = true;
      return false;
    }
    if (isAncestor(this.repo, before, after)) return true;
    ctx.warning(`not updating ${b.name} (new tip ${now} does not contain ${old})`);
    this.failed = true;
    return false;
  }

  private saveTags(): void {
    if (this.tags.length === 0) return;
    const { refs, ctx } = this.repo;
    try {
      const t = refs.transaction();
      for (const { name, oid } of this.tags) t.update(`refs/tags/${name}`, oid, undefined, { message: REFLOG_MESSAGE });
      t.commit();
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.error(e.message);
      this.failed = true;
    }
  }

  private saveMarks(): void {
    const { exportMarks } = this.settings;
    const { ctx } = this.repo;
    if (exportMarks === null || !this.marksRead) return;
    try {
      mkdirs(ctx.fs, exportMarks.path.replace(/\/[^/]*$/, ""));
    } catch {
      // the failure to write says enough
    }
    const problem = writeMarks(ctx, exportMarks, this.marks);
    if (problem === null) return;
    ctx.error(problem);
    this.failed = true;
  }
}
