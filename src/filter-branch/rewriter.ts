import { createCommit } from "../commit/create.js";
import type { Env } from "../context.js";
import { cleanIdentPart, identFor, splitIdent, type Ident, type IdentRole } from "../ident.js";
import { Index } from "../index/index.js";
import type { Oid } from "../objects/hash.js";
import { modeType } from "../objects/tree.js";
import { Repository } from "../repository.js";
import { RevisionQuery, type WalkedCommit } from "../revision/rev-list.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, GitError } from "../util/errors.js";
import { mkdirs, removeTree, writeText } from "../util/fsutil.js";
import { shQuote } from "../util/quote.js";
import { Stager } from "../worktree/stage.js";
import { reportFailures, unpackTrees } from "../worktree/unpack.js";
import { listUntracked } from "../worktree/untracked.js";
import { WorkTree } from "../worktree/worktree.js";
import { evaluate, evaluateOrDie, FilterShell, type Filters } from "./shell.js";

export interface RewriteOptions {
  filters: Filters;
  /** Make this directory the root. */
  subdirectory: BStr | null;
  /** Leave out commits that change nothing any more. */
  prune: boolean;
  /** Directory for our files, which is ours alone. */
  scratch: BStr;
  /** Revisions to rewrite, and paths that limit them. */
  revisions: readonly BStr[];
  paths: readonly BStr[];
}

const ROLES: readonly IdentRole[] = ["author", "committer"];
const VARIABLES = ROLES.flatMap((r) => ["NAME", "EMAIL", "DATE"].map((part) => `GIT_${r.toUpperCase()}_${part}`));

/** Makes the new commits and remembers what became of the old ones. */
export class Rewriter {
  /** The commits that stand for a rewritten one: usually one, none when it was dropped. */
  readonly map = new Map<Oid, readonly Oid[]>();
  /** What was named on the command line. */
  readonly query: RevisionQuery;
  private readonly shell: FilterShell | null;
  /** The repository as the filters see it. */
  private readonly inner: Repository;
  private readonly workDir: BStr;
  private ix: Index;

  constructor(
    private readonly repo: Repository,
    private readonly o: RewriteOptions,
  ) {
    const { ctx } = repo;
    for (const r of o.revisions) if (!r.startsWith("-") && !/\.\.|\^[!@-]|^\^/.test(r) && !revisions(repo).find(r)) throw revisions(repo).unknown(r);
    this.query = this.history(["--reverse", "--topo-order", ...o.revisions]);
    this.workDir = `${o.scratch}/t`;
    mkdirs(ctx.fs, this.workDir);
    mkdirs(ctx.fs, `${o.scratch}/map`);
    writeText(ctx.fs, `${o.scratch}/backup-refs`, repo.refs.list("refs/").map((r) => (r.oid === null ? "" : `${r.oid} ${repo.odb.typeOf(r.oid)}\t${r.name}\n`)).join(""));
    const env: Env = { ...ctx.env, GIT_DIR: repo.gitDir, GIT_WORK_TREE: ".", GIT_INDEX_FILE: `${this.workDir}/../index` };
    this.inner = new Repository(ctx.derive({ cwd: this.workDir, env }), { ...repo.layout, workTree: this.workDir, prefix: "", bare: false });
    this.ix = new Index(this.inner, this.inner.indexPath);
    this.shell = Object.keys(o.filters).length ? new FilterShell(ctx, this.workDir, env, o.filters, repo.algo.emptyTree) : null;
  }

  private history(args: readonly BStr[]): RevisionQuery {
    const paths = [...this.o.paths, ...(this.o.subdirectory === null ? [] : [this.o.subdirectory])];
    return RevisionQuery.parse(this.repo, ["--parents", ...(paths.length ? ["--simplify-merges"] : []), ...args, "--", ...paths], { fallback: "HEAD" });
  }

  /** Remember what became of a commit, for us and for the `map` function of filters. */
  record(old: Oid, now: readonly Oid[]): void {
    this.map.set(old, now);
    if (this.shell) writeText(this.repo.ctx.fs, `${this.o.scratch}/map/${old}`, now.map((l) => l + "\n").join(""));
  }

  /** Rewrite the history. Returns the number of commits in it. */
  run(): number {
    const { ctx } = this.repo;
    if (this.o.filters.setup !== undefined) this.shell!.send(`${evaluate("setup")} || die "filter setup failed: $filter_setup"`);
    const list = [...this.query.walk()];
    const start = ctx.platform.now();
    list.forEach((c, i) => {
      const spent = (ctx.platform.now() - start) / 1000;
      ctx.out(`\rRewrite ${c.oid} (${i + 1}/${list.length}) (${Math.floor(spent)} seconds passed, remaining ${Math.floor((spent * (list.length - i)) / (i || 1))} predicted)    `);
      if (!this.map.has(c.oid)) this.rewrite(c);
    });
    return list.length;
  }

  /** For a commit that the paths left out: its nearest ancestor that they did not. */
  remap(oid: Oid): void {
    if (this.map.has(oid) || (!this.o.paths.length && this.o.subdirectory === null)) return;
    for (const { oid: near } of this.history(["--max-count=1", oid]).walk()) this.record(oid, this.map.get(near) ?? [near]);
  }

  /** The name that the filter for tags gives this one. */
  renameTag(name: BStr): BStr {
    const shell = this.shell!;
    shell.send(`name=$(echo ${shQuote(name)} | ${evaluate("tag_name")}) || die "tag name filter failed: $filter_tag_name"`);
    return shell.values(["name"])[0] ?? "";
  }

  /** End the filters. Gives the status of their shell. */
  async close(): Promise<number> {
    const status = (await this.shell?.close()) ?? 0;
    removeTree(this.repo.ctx.fs, this.o.scratch);
    return status;
  }

  private rewrite(c: WalkedCommit): void {
    const { filters } = this.o;
    const { fs } = this.repo.ctx;
    const old = this.repo.commit(c.oid);
    let tree = this.oldTree(c);
    const parents: Oid[] = [];
    for (const p of c.shown) for (const now of this.map.get(p) ?? [p]) if (!parents.includes(now)) parents.push(now);
    if (!this.shell) return this.record(c.oid, this.commit(tree, parents, { author: tidy(old.author), committer: tidy(old.committer) }, old.message));

    if (filters.tree !== undefined) this.checkOut(tree);
    else this.loadIndex(tree);
    writeText(fs, `${this.o.scratch}/message.old`, old.message);
    const before = ROLES.flatMap((r) => identity(old[r]));
    const steps = [
      'cd "$workdir"',
      `GIT_COMMIT=${c.oid} ${VARIABLES.map((v, i) => `${v}=${shQuote(before[i]!)}`).join(" ")} parentstr=${shQuote(parents.map((p) => ` -p ${p}`).join(""))}`,
      `export GIT_COMMIT ${VARIABLES.join(" ")}`,
    ];
    if (filters.env !== undefined) steps.push(evaluateOrDie("env"));
    if (filters.tree !== undefined) {
      steps.push(evaluateOrDie("tree"));
      this.shell.send(...steps.splice(0));
      this.takeFiles();
    }
    if (filters.index !== undefined) steps.push(evaluateOrDie("index"));
    if (filters.parent !== undefined) steps.push(`parentstr=$(echo "$parentstr" | ${evaluate("parent")}) || die "parent filter failed: $filter_parent"`);
    const file = filters.msg === undefined ? "message.old" : "message";
    if (filters.msg !== undefined) steps.push(`(${evaluate("msg")}) <"$workdir/../message.old" >"$workdir/../message" || die "msg filter failed: $filter_msg"`);
    this.shell.send(...steps);

    if (filters.tree !== undefined || filters.index !== undefined) tree = this.newTree();
    if (filters.commit !== undefined) {
      this.shell.send(`sh -c "$filter_functions$filter_commit" "git commit-tree" ${tree} $parentstr <"$workdir/../${file}" 4>&- 5<&- >"$workdir/../map/${c.oid}" || die "could not write rewritten commit"`);
      this.map.set(c.oid, bin(fs.readFile(`${this.o.scratch}/map/${c.oid}`)).split("\n").filter((l) => l !== ""));
      return;
    }
    const values = this.shell.values([...VARIABLES, "parentstr"]);
    const message = filters.msg === undefined ? old.message : bin(fs.readFile(`${this.o.scratch}/message`));
    const [author, committer] = ROLES.map((role, i) => {
      const now = values.slice(3 * i, 3 * i + 3);
      return now.every((v, k) => v === before[3 * i + k]) ? tidy(old[role]) : this.person(role, now);
    });
    this.record(c.oid, this.commit(tree, filters.parent === undefined ? parents : this.parentsFrom(values.at(-1) ?? ""), { author: author!, committer: committer! }, message));
  }

  private oldTree(c: WalkedCommit): Oid {
    const { repo } = this;
    const { subdirectory } = this.o;
    if (subdirectory === null) return c.tree;
    const e = repo.treeEntry(c.tree, subdirectory.replace(/^(\.?\/+)+|^\.$/, ""));
    if (e && modeType(e.mode) !== "tree") throw fatal(`'${subdirectory}' is not a directory in commit ${c.oid}`);
    return e?.oid ?? repo.algo.emptyTree;
  }

  private commit(tree: Oid, parents: readonly Oid[], who: People, message: BStr): readonly Oid[] {
    if (this.o.prune) {
      if (parents.length === 1 && this.repo.node(parents[0]!).tree === tree) return parents;
      if (!parents.length && tree === this.repo.algo.emptyTree) return [];
    }
    try {
      return [createCommit(this.repo, { tree, parents, author: who.author, committer: who.committer, message, sign: false })];
    } catch (e) {
      throw this.unwritten(e);
    }
  }

  private person(role: IdentRole, [name, email, date]: (BStr | null)[]): Ident {
    const { ctx, config } = this.repo;
    const env = Object.fromEntries(Object.entries(ctx.env).filter(([k]) => !VARIABLES.includes(k)));
    try {
      return identFor(ctx.derive({ env }), config, role, { ...(name !== null ? { name } : {}), ...(email !== null ? { email } : {}), ...(date !== null ? { date } : {}) });
    } catch (e) {
      throw this.unwritten(e);
    }
  }

  /** The commits in "-p <commit> -p <commit>". */
  private parentsFrom(text: BStr): Oid[] {
    const words = text.split(/[ \t\n]+/).filter((w) => w !== "");
    const out: Oid[] = [];
    try {
      for (let i = 0; i < words.length; i += 2) {
        const name = words[i + 1];
        if (words[i] !== "-p" || name === undefined) throw fatal(`the parent filter wrote '${text}'`);
        const oid = revisions(this.repo).find(name)?.oid;
        if (oid === undefined) throw fatal(`not a valid object name ${name}`, "REVISION_NOT_FOUND");
        if (this.repo.odb.typeOf(oid) !== "commit") throw fatal(`${oid} is not a valid 'commit' object`, "OBJECT_TYPE_MISMATCH");
        if (!out.includes(oid)) out.push(oid);
      }
    } catch (e) {
      throw this.unwritten(e);
    }
    return out;
  }

  /** Say what went wrong, and what that means. */
  private unwritten(e: unknown): unknown {
    const { ctx } = this.repo;
    if (e instanceof ExitError || !(e instanceof GitError)) return e;
    ctx.report("fatal: ", e.message);
    ctx.err("could not write rewritten commit\n");
    return new ExitError(1);
  }

  // ---- files and index of the filters

  private newTree(): Oid {
    try {
      return this.inner.readIndex().writeTree();
    } catch (e) {
      if (!(e instanceof GitError) || (e.code !== "OBJECT_NOT_FOUND" && e.code !== "INDEX_CONFLICT")) throw e;
      if (e.code === "OBJECT_NOT_FOUND") this.repo.ctx.error(e.message);
      this.repo.ctx.report("fatal: ", "git-write-tree: error building trees");
      throw this.unwritten(fatal("not a valid object name "));
    }
  }

  private loadIndex(tree: Oid): void {
    unpackTrees(this.inner, this.ix, null, { trees: [tree], skipSparse: true });
    // A filter may be there to take broken entries out.
    this.ix.allowNull = true;
    this.ix.write();
  }

  private checkOut(tree: Oid): void {
    const { inner, ix } = this;
    const r = unpackTrees(inner, ix, new WorkTree(inner, () => ix), { trees: [tree], merge: true, update: true, reset: "untracked", skipSparse: true });
    if (!r.ok) {
      reportFailures(inner, r.failures, null);
      throw new ExitError(1);
    }
    ix.write();
  }

  /** Bring the index to the state of the files, ignored or not. */
  private takeFiles(): void {
    const { inner } = this;
    const ix = (this.ix = inner.readIndex());
    const wt = new WorkTree(inner, () => ix);
    const stager = new Stager(inner, ix, wt, { sparse: true, force: true });
    stager.changes(null);
    stager.files(listUntracked(inner, ix, { ignore: null }).untracked);
    for (const dir of listUntracked(inner, ix, { ignore: null, collapse: true, emptyDirs: true }).untracked) removeTree(inner.ctx.fs, wt.abs(dir.replace(/\/$/, "")));
    ix.write();
  }
}

interface People {
  author: BStr | Ident;
  committer: BStr | Ident;
}

/** The line as git would write it for the same person. What git would refuse stays as it is. */
function tidy(line: BStr): BStr {
  const i = splitIdent(line);
  const name = i ? cleanIdentPart(i.name) : "";
  return i?.date && name !== "" ? `${name} <${cleanIdentPart(i.email)}> ${i.rawDate}` : line;
}

/** Name, address and date as git takes them from the environment. */
function identity(line: BStr): [BStr, BStr, BStr] {
  const i = splitIdent(line);
  return i ? [i.name, i.email, i.date === null ? "" : `@${i.rawDate}`] : ["", "", ""];
}
