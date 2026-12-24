import type { Repository } from "../repository.js";
import { MODE_FILE, MODE_TREE, encodeTree, type TreeEntry } from "../objects/tree.js";
import { S_IFMT } from "../platform/types.js";
import type { Oid } from "../objects/hash.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { formatIdent } from "../ident.js";
import { sideId } from "./content.js";
import type { DiffContext } from "./diffcore.js";
import { DriverSet, type DiffDriver } from "./driver.js";
import type { DiffOptions } from "./options.js";
import { withTempFiles } from "./tempfile.js";
import type { DiffSide } from "./types.js";

/** A file as the textconv program of its driver shows it. */
export function convertedText(s: DiffSide, d: DiffDriver, opts: Pick<DiffOptions, "repo">, cx: DiffContext): BStr {
  if (s.mode === 0) return "";
  if (s.text !== undefined) return s.text;
  const { repo } = opts;
  const cache = d.cacheTextconv && repo && !s.read ? TextCache.of(repo, d) : null;
  const id = cache ? sideId(s, repo, cx) : "";
  // Work-tree files have ids that no object may exist for, so only stored content is remembered.
  const known = cache && !s.worktree ? cache.get(id) : null;
  if (known !== null) return (s.text = known);
  const out = runTextconv(s, d.textconv!, repo, cx);
  if (cache && !s.worktree) cache.put(id, out);
  return (s.text = out);
}

/** What textconv makes of a stored file, or null when its path has no such program. */
export function convertedBlob(repo: Repository, file: { path: BStr; mode: number; oid: Oid }, opts: DiffOptions, cx: DiffContext): BStr | null {
  const side: DiffSide = { ...file, dirty: 0 };
  const d = DriverSet.of(repo, cx).converter(side);
  return d ? convertedText(side, d, opts, cx) : null;
}

function runTextconv(s: DiffSide, command: BStr, repo: Repository | null, cx: DiffContext): BStr {
  const ctx = repo?.ctx ?? cx.ctx;
  if (!ctx) throw fatal("unable to read files to diff");
  return withTempFiles(ctx, repo, cx, (tmp) => {
    const r = ctx.run([command, tmp(s)], { shell: true, cwd: (cx.named ? null : repo?.workTree) ?? ctx.cwd });
    if (r.status !== 0 || r.error) throw fatal("unable to read files to diff");
    return bin(r.stdout);
  });
}

/** Results of a textconv program, kept as notes under refs/notes/textconv/<driver>. */
class TextCache {
  private static readonly caches = new WeakMap<Repository, Map<BStr, TextCache>>();
  private readonly ref: BStr;
  private notes: Map<Oid, Oid> | null = null;
  private dirty = false;
  private constructor(
    private readonly repo: Repository,
    private readonly driver: DiffDriver,
  ) {
    this.ref = `refs/notes/textconv/${driver.name}`;
  }
  static of(repo: Repository, d: DiffDriver): TextCache {
    let m = TextCache.caches.get(repo);
    if (!m) TextCache.caches.set(repo, (m = new Map<BStr, TextCache>()));
    let c = m.get(d.name);
    if (!c) m.set(d.name, (c = new TextCache(repo, d)));
    return c;
  }
  private load(): Map<Oid, Oid> {
    if (this.notes) return this.notes;
    const m = (this.notes = new Map<Oid, Oid>());
    const { repo } = this;
    const tip = repo.refs.oid(this.ref);
    if (tip === null) return m;
    const c = repo.commit(tip);
    // The command is the message; another command means other results.
    if (c.message.replace(/\n$/, "") !== this.driver.textconv) return m;
    const read = (tree: Oid, lead: string): void => {
      for (const e of repo.tree(tree)) {
        const name = lead + e.name;
        if ((e.mode & S_IFMT) === MODE_TREE) read(e.oid, name);
        else if (name.length === repo.algo.hexsz) m.set(name, e.oid);
      }
    };
    read(c.tree, "");
    return m;
  }
  get(id: Oid): BStr | null {
    const at = this.load().get(id);
    const o = at === undefined ? null : this.repo.odb.tryRead(at);
    return o ? bin(o.data) : null;
  }
  put(id: Oid, text: BStr): void {
    const notes = this.load();
    notes.set(id, this.repo.odb.write("blob", unbin(text)));
    if (!this.dirty) {
      this.dirty = true;
      this.repo.ctx.onExit(() => this.save());
    }
  }
  private save(): void {
    const { repo } = this;
    const entries: TreeEntry[] = [...this.notes!].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([name, oid]) => ({ mode: MODE_FILE, name, oid }));
    const tree = repo.odb.write("tree", encodeTree(entries));
    const who = formatIdent(repo.ident("author", { strict: false }));
    const by = formatIdent(repo.ident("committer", { strict: false }));
    const commit = repo.writeCommit({ tree, parents: [], author: who, committer: by, message: this.driver.textconv! });
    repo.refs.update(this.ref, commit);
    this.dirty = false;
  }
}
