import { signatureFormat, splitSignature } from "../commit/signature.js";
import { listTree, diffTrees, side } from "../diff/compare.js";
import { below, diffcore } from "../diff/diffcore.js";
import type { DiffOptions } from "../diff/options.js";
import type { DiffPair } from "../diff/types.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { parseTag } from "../objects/commit.js";
import { MODE_GITLINK } from "../objects/tree.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { RevisionQuery } from "../revision/rev-list.js";
import type { HistoryWalk } from "../revision/walk.js";
import { applyRefspecs } from "../transport/refspec.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { quotePath } from "../util/quote.js";
import { reencode } from "../worktree/convert.js";
import { Anonymizer } from "./anonymize.js";
import type { ExportMarks } from "./marks.js";
import type { ExportSettings, SignatureMode } from "./settings.js";

interface Signature {
  /** Hash algorithm of the commit that was signed. */
  algo: "sha1" | "sha256";
  text: BStr;
}

/** Deeper paths go first, so that a file can take the place of a directory. */
function before(a: BStr, b: BStr): number {
  if (a === b) return 0;
  if (a.startsWith(b) || b.startsWith(a)) return b.length - a.length;
  return a < b ? -1 : 1;
}

/** Writes commits, files and refs as commands for an importer. */
export class Exporter {
  private readonly names: Anonymizer | null;
  private readonly nullOid: Oid;
  /** Refs to set at the end, unless commits were written for them. */
  private readonly refs = new Map<BStr, Oid>();
  private readonly tags: { name: BStr; oid: Oid }[] = [];
  private written = 0;

  constructor(
    private readonly repo: Repository,
    private readonly settings: ExportSettings,
    private readonly marks: ExportMarks,
    private readonly diff: DiffOptions,
  ) {
    this.names = settings.anonymize && new Anonymizer(repo.algo, settings.anonymize);
    this.nullOid = repo.algo.nullOid;
  }

  /** `known` are commits that an earlier stream already had. */
  run(query: RevisionQuery, known: readonly Oid[]): void {
    const { settings } = this;
    if (settings.done) this.put("feature done\n");
    const starts = query.starts();
    const names = this.collectRefs(query);
    const walk = query.machine();
    for (const oid of known) walk.drop(oid);
    walk.start(starts.map((s) => ({ ...s, name: names.get(s.oid) ?? s.name })));
    for (const { entry } of query.noWalk ? walk.only(query.noWalk === "sorted") : walk.run()) this.commit(entry.node.oid, entry.parents, entry.source ?? "");
    this.finishRefs(walk);
    for (const { raw } of settings.refspecs) if (/^\+?:/.test(raw)) this.put(`reset ${raw.slice(raw.indexOf(":") + 1)}\nfrom ${this.nullOid}\n\n`);
    if (settings.done) this.put("done\n");
  }

  private put(text: BStr): void {
    this.repo.ctx.out(text);
  }
  private typeOf(oid: Oid): ObjectType {
    return this.repo.odb.info(oid).type;
  }
  private data(text: BStr): BStr {
    return `data ${text.length}\n${text}`;
  }
  private refName(name: BStr): BStr {
    return this.names ? this.names.ref(name) : name;
  }
  private reset(name: BStr, from: BStr): void {
    this.put(`reset ${this.refName(name)}\nfrom ${from}\n\n`);
  }
  /** Reference to an object, by its mark if it has one. */
  private reference(oid: Oid): BStr {
    const mark = this.marks.find(oid);
    return mark === null ? oid : `:${mark}`;
  }

  // ---- refs

  /** Note the refs on the command line. Returns the names that commits lend to their history. */
  private collectRefs(query: RevisionQuery): Map<Oid, BStr> {
    const { repo, settings } = this;
    const names = new Map<Oid, BStr>();
    for (const it of query.items) {
      if (it.exclude || it.self) continue;
      const found = revisions(repo).findRef(it.ref ?? it.name);
      if (found?.count !== 1) continue;
      const name = applyRefspecs(settings.refspecs, found.ref)?.dst || found.ref;
      let { oid } = it;
      let type = this.typeOf(oid);
      const annotated = type === "tag";
      while (type === "tag") {
        this.tags.push({ name, oid });
        oid = parseTag(repo.odb.read(oid).data, oid).object;
        type = this.typeOf(oid);
      }
      if (type === "blob" && annotated) this.blob(oid);
      else if (type !== "commit") repo.ctx.warning(annotated ? `tag points to object of unexpected type ${type}, skipping.` : `${it.name}: unexpected object of type ${type}, skipping.`);
      else {
        if (!annotated) this.refs.set(name, oid);
        if (!names.has(oid)) names.set(oid, name);
      }
    }
    return names;
  }

  private finishRefs(walk: HistoryWalk): void {
    for (const name of [...this.refs.keys()].sort().reverse()) {
      const at = walk.standIn(this.refs.get(name)!);
      const mark = at === null ? null : this.marks.find(at);
      this.reset(name, mark !== null ? `:${mark}` : at !== null && this.settings.excludedParents ? at : this.nullOid);
      if (mark !== null) this.count();
    }
    for (const { name, oid } of this.tags.reverse()) this.tag(name, oid, walk);
  }

  private tag(ref: BStr, oid: Oid, walk: HistoryWalk): void {
    const { repo, settings, marks, names } = this;
    const text = bin(repo.odb.read(oid).data);
    const { object } = parseTag(repo.odb.read(oid).data, oid);
    let last = object;
    let type = this.typeOf(last);
    const direct = type;
    while (type === "tag") {
      last = parseTag(repo.odb.read(last).data, last).object;
      type = this.typeOf(last);
    }
    if (type === "tree") {
      repo.ctx.warning(`omitting tag ${oid},\nsince tags of trees (or tags of tags of trees, etc.) are not supported.`);
      return;
    }

    const end = text.indexOf("\n\n");
    const header = end < 0 ? text : text.slice(0, end + 1);
    let tagger = /\n(tagger .*)/.exec(header)?.[1] ?? null;
    if (tagger === null) tagger = settings.fakeTagger ? "tagger Unspecified Tagger <unspecified-tagger> 0 +0000" : "";
    else if (names) tagger = "tagger " + names.identity(tagger.slice(7));
    let message = end < 0 ? "" : text.slice(end + 2);
    if (names) message = names.tagMessage(message);
    const { payload, signature } = splitSignature(message);
    if (signature !== "") message = this.signedTag(oid, message, payload);

    let from = marks.find(object);
    if (from === null) {
      if (settings.filteredTags === "abort") throw fatal(`tag ${oid} tags unexported object; use --tag-of-filtered-object=<mode> to handle it`);
      if (settings.filteredTags === "drop") return;
      if (direct === "tag" && !settings.markTags) throw fatal("cannot export nested tags unless --mark-tags is specified.");
      if (direct === "commit") {
        const at = walk.standIn(object);
        if (at === null) {
          this.reset(ref, this.nullOid);
          return;
        }
        from = marks.find(at);
      }
    }
    if (direct === "tag") this.reset(ref, this.nullOid);
    let out = `tag ${this.refName(ref).replace(/^refs\/tags\//, "")}\n`;
    if (settings.markTags) out += `mark :${marks.add(oid)}\n`;
    out += `from ${from === null ? object : `:${from}`}\n`;
    if (settings.originalIds) out += `original-oid ${oid}\n`;
    this.put(`${out}${tagger === "" ? "" : tagger + "\n"}${this.data(message)}\n`);
  }

  private signedTag(oid: Oid, message: BStr, payload: BStr): BStr {
    const { ctx } = this.repo;
    switch (this.settings.signedTags) {
      case "abort": throw fatal(`encountered signed tag ${oid}; use --signed-tags=<mode> to handle it`);
      case "warn-verbatim": ctx.warning(`exporting signed tag ${oid}`); return message;
      case "verbatim": return message;
      case "warn-strip": ctx.warning(`stripping signature from tag ${oid}`); return payload;
      case "strip": return payload;
    }
  }

  // ---- files

  private count(): void {
    const { progress } = this.settings;
    if (progress !== 0 && ++this.written % progress === 0) this.put(`progress ${this.written} objects\n`);
  }

  private blob(oid: Oid): void {
    const { repo, settings, marks, names } = this;
    if (!settings.data || oid === this.nullOid || marks.find(oid) !== null) return;
    const type = repo.odb.info(oid).type;
    if (type !== "blob") throw fatal(`oid ${oid} is not a blob`);
    const data = names ? null : repo.odb.read(oid).data;
    const text = names?.blob() ?? "";
    this.put(`blob\nmark :${marks.add(oid)}\n${settings.originalIds ? `original-oid ${oid}\n` : ""}data ${data ? data.length : text.length}\n`);
    if (data) repo.ctx.stdout.write(data);
    this.put(text + "\n");
    this.count();
  }

  private path(path: BStr): BStr {
    const name = this.names ? this.names.path(path) : path;
    const quoted = quotePath(name);
    return quoted === name && name.includes(" ") ? `"${name}"` : quoted;
  }

  private changes(pairs: readonly DiffPair[]): BStr {
    const { settings, names } = this;
    const changed = new Set<BStr>();
    let out = settings.fullTree ? "deleteall\n" : "";
    for (const { one, two, status } of [...pairs].sort((a, b) => before(a.one.path, b.one.path))) {
      if (status === "D") {
        out += `D ${this.path(one.path)}\n`;
        changed.add(one.path);
        continue;
      }
      let same = false;
      if ((status === "C" || status === "R") && !changed.has(one.path)) {
        out += `${status} ${this.path(one.path)} ${this.path(two.path)}\n`;
        same = one.oid === two.oid && one.mode === two.mode;
      }
      if (!same) {
        const plain = !settings.data || two.mode === MODE_GITLINK;
        const what = plain ? (names ? names.oid(two.oid) : two.oid) : this.reference(two.oid);
        out += `M ${two.mode.toString(8).padStart(6, "0")} ${what} ${this.path(two.path)}\n`;
      }
      changed.add(two.path);
    }
    return out;
  }

  private filesOf(tree: Oid): DiffPair[] {
    const { repo, diff } = this;
    const pairs: DiffPair[] = [];
    listTree(repo, tree, (path, mode, oid) => {
      if (!diff.pathspec || diff.pathspec.empty || diff.pathspec.matches(path, false)) pairs.push({ one: side(path, 0, this.nullOid), two: side(path, mode, oid), status: "A", score: 0 });
    });
    return pairs;
  }

  // ---- commits

  private commit(oid: Oid, parents: readonly Oid[], source: BStr): void {
    const { repo, settings, marks, names, diff } = this;
    const text = bin(repo.odb.read(oid).data);
    const end = text.indexOf("\n\n");
    const header = "\n" + (end < 0 ? text : text.slice(0, end + 1));
    let message = end < 0 ? "" : text.slice(end + 2);
    const find = (key: string, at = 0): { value: BStr; end: number } | null => {
      const start = header.indexOf(`\n${key} `, at);
      if (start < 0) return null;
      const stop = header.indexOf("\n", start + 1);
      return { value: header.slice(start + key.length + 2, stop), end: stop };
    };
    const author = find("author");
    if (!author) throw fatal(`could not find author in commit ${oid}`);
    const committer = find("committer", author.end);
    if (!committer) throw fatal(`could not find committer in commit ${oid}`);
    const encoding = find("encoding", committer.end);
    const signatures = this.signatures(header, (encoding ?? committer).end);

    const { tree } = repo.node(oid);
    const first = parents[0];
    const relative = first !== undefined && !settings.fullTree && (marks.find(first) !== null || settings.excludedParents);
    // Blobs are written for all files looked at, even if they only serve as possible sources of copies.
    const all = relative ? diffTrees(repo, repo.node(first).tree, tree, diff) : this.filesOf(tree);
    const files = diff.relative === null ? all : below(all, diff.relative);
    for (const p of files) if (p.two.mode !== MODE_GITLINK) this.blob(p.two.oid);
    const pairs = relative ? diffcore(files, diff) : files;

    this.refs.delete(source);
    const ref = this.refName(source);
    let committerLine = committer.value;
    let authorLine = author.value;
    if (names) {
      committerLine = names.identity(committerLine);
      authorLine = names.identity(authorLine);
      message = names.commitMessage();
    }
    let kept = encoding && !names ? encoding.value : null;
    if (kept !== null && settings.reencode === "abort") throw fatal(`encountered commit-specific encoding ${kept} in commit ${oid}; use --reencode=[yes|no] to handle it`);
    if (kept !== null && settings.reencode === "yes") {
      const converted = reencode(message, kept, "UTF-8");
      if (converted !== null) {
        message = converted;
        kept = null;
      }
    }

    let out = first === undefined ? `reset ${ref}\n` : "";
    out += `commit ${ref}\nmark :${marks.add(oid)}\n${settings.originalIds ? `original-oid ${oid}\n` : ""}author ${authorLine}\ncommitter ${committerLine}\n`;
    out += this.signed(oid, signatures);
    if (kept !== null) out += `encoding ${kept}\n`;
    out += this.data(message);
    let word = "from";
    for (const p of parents) {
      const mark = marks.find(p);
      if (mark === null && !settings.excludedParents) continue;
      out += `${word} ${mark === null ? (names ? names.oid(p) : p) : `:${mark}`}\n`;
      word = "merge";
    }
    this.put(`${out}${this.changes(pairs)}\n`);
    this.count();
  }

  /** Signatures in the header from `at` on. */
  private signatures(header: BStr, at: number): Signature[] {
    const out: Signature[] = [];
    for (const [, sha256, first, more] of header.slice(at).matchAll(/\ngpgsig(-sha256)? (.*)((?:\n .*)*)/g)) {
      out.push({ algo: sha256 ? "sha256" : "sha1", text: first! + more!.replace(/\n /g, "\n") });
    }
    return out;
  }

  private signed(oid: Oid, list: readonly Signature[]): BStr {
    if (!list.length) return "";
    const { ctx } = this.repo;
    const mode: SignatureMode = this.settings.signedCommits;
    if (mode === "abort") throw fatal(`encountered signed commit ${oid}; use --signed-commits=<mode> to handle it`);
    if (mode === "warn-strip") ctx.warning(`stripping signature(s) from commit ${oid}`);
    if (mode === "warn-strip" || mode === "strip") return "";
    if (mode === "warn-verbatim") ctx.warning(`exporting ${list.length} signature(s) for commit ${oid}`);
    return list.map(({ algo, text }) => `gpgsig ${algo} ${signatureFormat(text) ?? "unknown"}\n${this.data(text)}\n`).join("");
  }
}
