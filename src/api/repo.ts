import { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { parseRefspecs, sourcesOf } from "../transport/refspec.js";
import { fromText, textBytes, toText } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { resolve } from "../util/paths.js";
import { compareTreeEntries, encodeTree } from "../objects/tree.js";
import { GitCommandError } from "./command-error.js";
import type { Git, RunOptions, Stoppable } from "./git.js";
import { COMMIT_FORMAT, isNull, parseCommits, parseDiff, parseSignature, parseStatus } from "./parse.js";
import type {
  BlameLine,
  Branch,
  CommandResult,
  Commit,
  FileDiff,
  GitObject,
  GrepMatch,
  MergeOutcome,
  Person,
  Ref,
  RefUpdate,
  ReflogItem,
  Remote,
  SequenceOutcome,
  StashEntry,
  Status,
  Submodule,
  Tag,
  TreeItem,
  Worktree,
} from "./types.js";

export interface LogOptions {
  /** Revisions and ranges: "main", "v1.0..HEAD", ["main", "^release"]. HEAD by default. */
  revisions?: string | readonly string[];
  paths?: readonly string[];
  maxCount?: number;
  skip?: number;
  since?: Date | string;
  until?: Date | string;
  author?: string;
  /** Pattern the message has to match. */
  grep?: string;
  firstParent?: boolean;
  noMerges?: boolean;
  /** Every ref instead of just the given revisions. */
  all?: boolean;
  /** Follow one file across renames. */
  follow?: boolean;
  order?: "date" | "topo" | "author-date";
  reverse?: boolean;
}
export interface DiffRequest {
  /** Compare this revision... */
  from?: string;
  /** ...with this one, or with the files when missing. */
  to?: string;
  /** HEAD (or `from`) against the index. */
  staged?: boolean;
  paths?: readonly string[];
  context?: number;
  /** Detect renames; on by default. */
  renames?: boolean;
  copies?: boolean;
  algorithm?: "myers" | "minimal" | "patience" | "histogram";
  ignoreWhitespace?: "all" | "change" | "at-eol";
}
export interface CommitOptions {
  message?: string;
  author?: Person & { date?: Date };
  /** Commit time; defaults to now. */
  date?: Date;
  amend?: boolean;
  /** Stage changes of tracked files first. */
  all?: boolean;
  allowEmpty?: boolean;
  /** Commit only these paths. */
  paths?: readonly string[];
  /** Sign with the configured key, or the one given. */
  sign?: boolean | string;
  signoff?: boolean;
  /** Skip the pre-commit and commit-msg hooks. */
  noVerify?: boolean;
  trailers?: Record<string, string>;
}
export interface MergeOptions {
  message?: string;
  fastForward?: "allow" | "never" | "only";
  squash?: boolean;
  noCommit?: boolean;
  strategy?: string;
  strategyOptions?: readonly string[];
  allowUnrelatedHistories?: boolean;
}
export interface FetchOptions extends Stoppable {
  remote?: string;
  refspecs?: readonly string[];
  prune?: boolean;
  tags?: boolean;
  depth?: number;
  unshallow?: boolean;
  all?: boolean;
  force?: boolean;
}
export interface PullOptions extends Stoppable {
  remote?: string;
  branch?: string;
  rebase?: boolean;
  fastForwardOnly?: boolean;
}
export interface PushOptions extends Stoppable {
  remote?: string;
  refspecs?: readonly string[];
  /** "lease" refuses when the remote moved since the last fetch. */
  force?: boolean | "lease";
  tags?: boolean;
  setUpstream?: boolean;
  delete?: boolean;
  atomic?: boolean;
  dryRun?: boolean;
  pushOptions?: readonly string[];
}

const list = (v: string | readonly string[] | undefined): string[] => (v === undefined ? [] : typeof v === "string" ? [v] : [...v]);
const when = (d: Date | string): string => (typeof d === "string" ? d : `@${Math.floor(d.getTime() / 1000)}`);
const paths = (p: readonly string[] | undefined): string[] => (p?.length ? ["--", ...p] : []);
const stop = ({ signal }: Stoppable): Stoppable => (signal ? { signal } : {});
const rows = (s: string): string[] => s.split("\n").filter((l) => l !== "");

/** One repository. Paths are relative to the directory it was opened in. */
export class Repo {
  private constructor(
    readonly git: Git,
    readonly directory: string,
    readonly gitDir: string,
    /** Null for bare repositories. */
    readonly workTree: string | null,
    readonly objectFormat: "sha1" | "sha256",
  ) {}

  static open(git: Git, directory: string): Repo {
    const ctx = git.context({ cwd: directory });
    if (!ctx.fs.stat(ctx.cwd)) throw new GitError("NOT_FOUND", `no such directory: ${directory}`);
    const r = Repository.discover(ctx);
    ctx.release();
    return new Repo(git, directory, toText(r.gitDir), r.workTree === null ? null : toText(r.workTree), r.algo.name);
  }

  /** Run any git command here. */
  run(args: readonly string[], o: RunOptions = {}): Promise<CommandResult> {
    return this.git.run(args, { cwd: this.directory, ...o });
  }
  private async text(...args: string[]): Promise<string> {
    return (await this.run(args)).stdout;
  }
  /** Fresh view of the repository for direct object access. */
  private with<T>(f: (r: Repository) => T): T {
    const ctx = this.git.context({ cwd: this.directory });
    try {
      return f(Repository.discover(ctx));
    } finally {
      ctx.release();
    }
  }

  // ---- work tree and index

  /** What changed: staged, not staged, untracked, in conflict; and how the branch compares with its upstream. */
  async status(o: { untracked?: "no" | "normal" | "all"; ignored?: boolean; paths?: readonly string[] } = {}): Promise<Status> {
    const args = ["status", "--porcelain=v2", "-z", "--branch", "--show-stash", "--ahead-behind", `--untracked-files=${o.untracked ?? "normal"}`];
    if (o.ignored) args.push("--ignored");
    return parseStatus(await this.text(...args, ...paths(o.paths)));
  }
  /** Stage files; without paths, everything that changed. */
  async add(what?: string | readonly string[], o: { force?: boolean; intentToAdd?: boolean; updateOnly?: boolean } = {}): Promise<void> {
    const args = ["add"];
    if (o.force) args.push("--force");
    if (o.intentToAdd) args.push("--intent-to-add");
    if (o.updateOnly) args.push("--update");
    else if (what === undefined) args.push("--all");
    await this.run([...args, ...paths(list(what))]);
  }
  /** Remove files from the index and from disk; with `cached` from the index only. */
  async remove(what: string | readonly string[], o: { cached?: boolean; force?: boolean; recursive?: boolean } = {}): Promise<void> {
    await this.run(["rm", "--quiet", ...(o.cached ? ["--cached"] : []), ...(o.force ? ["--force"] : []), ...(o.recursive ? ["-r"] : []), ...paths(list(what))]);
  }
  /** Rename or move tracked files. */
  async move(from: string | readonly string[], to: string, o: { force?: boolean } = {}): Promise<void> {
    await this.run(["mv", ...(o.force ? ["--force"] : []), "--", ...list(from), to]);
  }
  /** Bring files back from the index, or with `source` from a revision. */
  async restore(what: string | readonly string[], o: { staged?: boolean; workTree?: boolean; source?: string } = {}): Promise<void> {
    const args = ["restore"];
    if (o.staged) args.push("--staged");
    if (o.workTree ?? !o.staged) args.push("--worktree");
    if (o.source) args.push(`--source=${o.source}`);
    await this.run([...args, ...paths(list(what))]);
  }
  /** Point the branch at another commit. "soft" keeps index and files, "mixed" keeps the files, "hard" keeps neither. */
  async reset(to = "HEAD", mode: "soft" | "mixed" | "hard" | "merge" | "keep" = "mixed"): Promise<void> {
    await this.run(["reset", "--quiet", `--${mode}`, to, "--"]);
  }
  /** Remove untracked files; returns what was removed. */
  async clean(o: { directories?: boolean; ignored?: boolean; dryRun?: boolean; paths?: readonly string[] } = {}): Promise<string[]> {
    const args = ["-c", "core.quotePath=false", "clean", o.dryRun ? "--dry-run" : "--force", ...(o.directories ? ["-d"] : []), ...(o.ignored ? ["-x"] : [])];
    return rows(await this.text(...args, ...paths(o.paths))).map((l) => l.replace(/^(Would remove|Removing) /, ""));
  }
  /** Tracked files. */
  async listFiles(o: { paths?: readonly string[] } = {}): Promise<string[]> {
    return (await this.text("ls-files", "-z", ...paths(o.paths))).split("\0").filter(Boolean);
  }

  // ---- history

  /** Commit what is staged, or with `all` every change in tracked files. Rejects with NOTHING_TO_COMMIT when there is nothing. */
  async commit(o: CommitOptions | string): Promise<Commit> {
    const c = typeof o === "string" ? { message: o } : o;
    const args = ["commit", "--quiet"];
    if (c.message !== undefined) args.push("--file=-");
    else if (c.amend) args.push("--no-edit");
    if (c.amend) args.push("--amend");
    if (c.all) args.push("--all");
    if (c.allowEmpty) args.push("--allow-empty");
    if (c.sign) args.push(c.sign === true ? "--gpg-sign" : `--gpg-sign=${c.sign}`);
    if (c.signoff) args.push("--signoff");
    if (c.noVerify) args.push("--no-verify");
    for (const [k, v] of Object.entries(c.trailers ?? {})) args.push(`--trailer=${k}: ${v}`);
    if (c.author) args.push(`--author=${c.author.name} <${c.author.email}>`);
    const date = c.author?.date ?? c.date;
    if (date) args.push(`--date=${when(date)} +0000`);
    const env = c.date ? { GIT_COMMITTER_DATE: `${when(c.date)} +0000` } : undefined;
    await this.run([...args, ...paths(c.paths)], { stdin: c.message ?? "", ...(env ? { env } : {}) });
    return this.show("HEAD");
  }

  private logArgs(o: LogOptions): string[] {
    const args = ["log", `--format=${COMMIT_FORMAT}`, "--date=raw", "--decorate=full", "--no-show-signature", "--no-color"];
    if (o.maxCount !== undefined) args.push(`--max-count=${o.maxCount}`);
    if (o.skip) args.push(`--skip=${o.skip}`);
    if (o.since) args.push(`--since=${when(o.since)}`);
    if (o.until) args.push(`--until=${when(o.until)}`);
    if (o.author) args.push(`--author=${o.author}`);
    if (o.grep) args.push(`--grep=${o.grep}`);
    if (o.firstParent) args.push("--first-parent");
    if (o.noMerges) args.push("--no-merges");
    if (o.all) args.push("--all");
    if (o.follow) args.push("--follow");
    if (o.order) args.push(`--${o.order}-order`);
    if (o.reverse) args.push("--reverse");
    return [...args, "--end-of-options", ...list(o.revisions), "--", ...(o.paths ?? [])];
  }
  /** Commits, newest first. */
  async log(o: LogOptions = {}): Promise<Commit[]> {
    return parseCommits(await this.text(...this.logArgs(o)));
  }
  /** Like `log`, a page at a time, for long histories. */
  async *walk(o: LogOptions = {}, pageSize = 500): AsyncGenerator<Commit> {
    let left = o.maxCount ?? Infinity;
    let skip = o.skip ?? 0;
    while (left > 0) {
      const page = await this.log({ ...o, skip, maxCount: Math.min(left, pageSize) });
      yield* page;
      if (page.length < Math.min(left, pageSize)) return;
      left -= page.length;
      skip += page.length;
    }
  }
  /** One commit. */
  async show(revision = "HEAD"): Promise<Commit> {
    const [c] = await this.log({ revisions: `${revision}^{commit}`, maxCount: 1 });
    if (!c) throw new GitError("REVISION_NOT_FOUND", `no such commit: ${revision}`);
    return c;
  }

  private diffArgs(o: DiffRequest): string[] {
    const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--full-index", "--default-prefix", "--submodule=short"];
    args.push(o.copies ? "--find-copies" : o.renames === false ? "--no-renames" : "--find-renames");
    if (o.context !== undefined) args.push(`--unified=${o.context}`);
    if (o.algorithm) args.push(`--diff-algorithm=${o.algorithm}`);
    if (o.ignoreWhitespace) args.push(o.ignoreWhitespace === "all" ? "--ignore-all-space" : o.ignoreWhitespace === "change" ? "--ignore-space-change" : "--ignore-space-at-eol");
    if (o.staged) args.push("--cached");
    return args;
  }
  private diffTail(o: DiffRequest): string[] {
    return ["--end-of-options", ...list(o.from), ...list(o.to), "--", ...(o.paths ?? [])];
  }
  /** Changes as data. Defaults to unstaged changes, like `git diff`. */
  async diff(o: DiffRequest = {}): Promise<FileDiff[]> {
    const args = this.diffArgs(o);
    const raw = await this.text(...args, "--raw", "-z", ...this.diffTail(o));
    if (raw === "") return [];
    return parseDiff(raw, await this.text(...args, "--patch", ...this.diffTail(o)));
  }
  /** Changes as a patch that `apply` understands. */
  async patch(o: DiffRequest = {}): Promise<string> {
    return this.text(...this.diffArgs(o), "--patch", "--binary", ...this.diffTail(o));
  }
  /** Apply a patch to the files; with `index` to the index as well, with `cached` only there. */
  async apply(patch: string | Uint8Array, o: { index?: boolean; cached?: boolean; reverse?: boolean; threeWay?: boolean; check?: boolean } = {}): Promise<void> {
    const args = ["apply"];
    if (o.index) args.push("--index");
    if (o.cached) args.push("--cached");
    if (o.reverse) args.push("--reverse");
    if (o.threeWay) args.push("--3way");
    if (o.check) args.push("--check");
    await this.run([...args, "-"], { stdin: patch });
  }
  /** Who last changed each line. */
  async blame(path: string, o: { revision?: string; from?: number; to?: number; ignoreWhitespace?: boolean; detectMoves?: boolean } = {}): Promise<BlameLine[]> {
    const args = ["blame", "--line-porcelain"];
    if (o.ignoreWhitespace) args.push("-w");
    if (o.detectMoves) args.push("-M");
    if (o.from !== undefined || o.to !== undefined) args.push("-L", `${o.from ?? 1},${o.to ?? ""}`);
    const text = await this.text(...args, ...list(o.revision), "--", path);
    const out: BlameLine[] = [];
    let head: RegExpExecArray | null = null;
    let f: Record<string, string> = {};
    for (const l of text.split("\n")) {
      if (!head) {
        head = /^([0-9a-f]{40,64}) (\d+) (\d+)/.exec(l);
        f = {};
      } else if (l.startsWith("\t")) {
        out.push({
          oid: head[1]!,
          originalLine: Number(head[2]),
          line: Number(head[3]),
          text: l.slice(1),
          path: f["filename"] ?? path,
          author: parseSignature(f["author"] ?? "", (f["author-mail"] ?? "").replace(/^<|>$/g, ""), `${f["author-time"]} ${f["author-tz"]}`),
          summary: f["summary"] ?? "",
          boundary: "boundary" in f,
        });
        head = null;
      } else {
        const sp = l.indexOf(" ");
        f[sp < 0 ? l : l.slice(0, sp)] = sp < 0 ? "" : l.slice(sp + 1);
      }
    }
    return out;
  }
  /** Search tracked files, or those of a revision. Empty when nothing matches. */
  async grep(pattern: string, o: { revision?: string; paths?: readonly string[]; ignoreCase?: boolean; fixed?: boolean; extended?: boolean; word?: boolean } = {}): Promise<GrepMatch[]> {
    const args = ["grep", "-z", "--line-number", "--column", "--no-color", "-I", "--full-name"];
    if (o.ignoreCase) args.push("--ignore-case");
    if (o.word) args.push("--word-regexp");
    args.push(o.fixed ? "--fixed-strings" : o.extended === false ? "--basic-regexp" : "--extended-regexp");
    const r = await this.run([...args, "-e", pattern, ...list(o.revision), ...paths(o.paths)], { accept: [0, 1] });
    return rows(r.stdout).map((l) => {
      const [name, line, column, ...text] = l.split("\0");
      const rev = o.revision !== undefined ? { revision: o.revision } : {};
      return { path: o.revision !== undefined ? name!.slice(o.revision.length + 1) : name!, line: Number(line), column: Number(column), text: text.join("\0"), ...rev };
    });
  }
  /** The best common ancestor; null for unrelated histories. */
  async mergeBase(a: string, b: string): Promise<string | null> {
    return (await this.run(["merge-base", a, b], { accept: [0, 1] })).stdout.trim() || null;
  }
  /** Whether everything in `ancestor` is also in `descendant`. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.run(["merge-base", "--is-ancestor", ancestor, descendant], { accept: [0, 1] })).exitCode === 0;
  }
  /** Readable name such as "v1.2-4-gabc1234". */
  async describe(revision = "HEAD", o: { tags?: boolean; always?: boolean; dirty?: boolean } = {}): Promise<string> {
    const args = ["describe", ...(o.tags ? ["--tags"] : []), ...(o.always ? ["--always"] : [])];
    return (await this.text(...args, ...(o.dirty ? ["--dirty"] : [revision]))).trim();
  }
  /** Where a ref was before, latest first. */
  async reflog(ref = "HEAD"): Promise<ReflogItem[]> {
    return this.with((r) => {
      const name = ref === "HEAD" ? "HEAD" : (revisions(r).findLog(fromText(ref))?.ref ?? fromText(ref));
      return r.refs
        .reflog(name)
        .map((e): ReflogItem => {
          const m = /^(.*?) ?<([^>]*)>$/.exec(e.who);
          return { oid: e.new, previous: e.old, message: toText(e.message), who: { name: toText(m?.[1] ?? e.who), email: toText(m?.[2] ?? ""), date: new Date(e.time * 1000), timezoneOffset: Math.sign(e.tz) * (Math.floor(Math.abs(e.tz) / 100) * 60 + (Math.abs(e.tz) % 100)) } };
        })
        .reverse();
    });
  }

  // ---- branches, tags, refs

  /** Switch to a branch; `create` starts it here or at `startPoint`. */
  async switch(branch: string, o: { create?: boolean; startPoint?: string; force?: boolean; detach?: boolean; orphan?: boolean } = {}): Promise<void> {
    const args = ["switch", "--quiet"];
    if (o.force) args.push("--discard-changes");
    if (o.detach) args.push("--detach");
    if (o.orphan) args.push("--orphan");
    else if (o.create) args.push("--create");
    await this.run([...args, branch, ...list(o.startPoint)]);
  }
  /** Null while HEAD is detached. */
  async currentBranch(): Promise<string | null> {
    return this.with((r) => {
      const h = r.headRef();
      return h?.startsWith("refs/heads/") ? toText(h.slice(11)) : null;
    });
  }
  /** Local branches; with `remote` those of remotes, with `all` both. */
  async branches(o: { remote?: boolean; all?: boolean } = {}): Promise<Branch[]> {
    const where = o.all ? ["refs/heads", "refs/remotes"] : [o.remote ? "refs/remotes" : "refs/heads"];
    const fmt = ["%(refname)", "%(objectname)", "%(HEAD)", "%(upstream:short)", "%(upstream:track,nobracket)", "%(symref)"].join("%00");
    return rows(await this.text("for-each-ref", `--format=${fmt}`, ...where)).flatMap((l) => {
      const [ref, oid, head, upstream, track, symref] = l.split("\0") as [string, string, string, string, string, string];
      if (symref) return [];
      const n = (what: string): number => Number(new RegExp(`${what} (\\d+)`).exec(track)?.[1] ?? 0);
      return [{ name: ref.replace(/^refs\/(heads|remotes)\//, ""), ref, oid, current: head === "*", remote: ref.startsWith("refs/remotes/"), upstream: upstream || null, ahead: n("ahead"), behind: n("behind"), upstreamGone: track === "gone" }];
    });
  }
  /** Create a branch at HEAD or `startPoint`, and stay on the current one. */
  async createBranch(name: string, o: { startPoint?: string; force?: boolean; track?: boolean } = {}): Promise<void> {
    await this.run(["branch", ...(o.force ? ["--force"] : []), ...(o.track === undefined ? [] : [o.track ? "--track" : "--no-track"]), "--", name, ...list(o.startPoint)]);
  }
  /** Rejects with NOT_MERGED when commits would be lost, unless forced. */
  async deleteBranch(name: string | readonly string[], o: { force?: boolean; remote?: boolean } = {}): Promise<void> {
    await this.run(["branch", "--quiet", o.force ? "-D" : "-d", ...(o.remote ? ["--remotes"] : []), "--", ...list(name)]);
  }
  /** Rename a branch with its reflog and settings. */
  async renameBranch(from: string, to: string, o: { force?: boolean } = {}): Promise<void> {
    await this.run(["branch", o.force ? "-M" : "-m", "--", from, to]);
  }
  /** Set the upstream of a branch, or clear it with null. */
  async setUpstream(branch: string, upstream: string | null): Promise<void> {
    await this.run(upstream === null ? ["branch", "--quiet", "--unset-upstream", branch] : ["branch", "--quiet", `--set-upstream-to=${upstream}`, branch]);
  }
  /** All tags, or those that match a pattern such as "v1.*". */
  async tags(o: { pattern?: string } = {}): Promise<Tag[]> {
    const fmt = ["%(refname)", "%(objectname)", "%(objecttype)", "%(*objectname)", "%(taggername)", "%(taggeremail:trim)", "%(taggerdate:raw)", "%(contents)"].join("%00") + "%00%01";
    const text = await this.text("for-each-ref", `--format=${fmt}`, o.pattern ? `refs/tags/${o.pattern}` : "refs/tags");
    return text
      .split("\0\x01")
      .map((t) => t.replace(/^\n/, ""))
      .filter((t) => t !== "")
      .map((t) => {
        const [ref, oid, type, peeled, name, email, date, ...msg] = t.split("\0") as [string, string, string, string, string, string, string, ...string[]];
        const full = type === "tag";
        return { name: ref.slice(10), target: full ? peeled : oid, object: full ? oid : null, tagger: full && date ? parseSignature(name, email, date) : null, message: full ? msg.join("\0").replace(/\n$/, "") : null };
      });
  }
  /** Tag HEAD or `target`. A message or a signature makes it an annotated tag. */
  async createTag(name: string, o: { target?: string; message?: string; sign?: boolean | string; force?: boolean } = {}): Promise<void> {
    const args = ["tag"];
    if (o.force) args.push("--force");
    if (o.sign) args.push(o.sign === true ? "--sign" : `--local-user=${o.sign}`);
    if (o.message !== undefined) args.push("--annotate", "--file=-");
    await this.run([...args, "--", name, ...list(o.target)], { stdin: o.message ?? "" });
  }
  /** Delete tags here; `push({ refspecs: ["v1"], delete: true })` does it on the remote. */
  async deleteTag(name: string | readonly string[]): Promise<void> {
    await this.run(["tag", "--delete", "--", ...list(name)]);
  }
  /** Every ref below `prefix`, "refs/" by default. */
  async refs(prefix = "refs/"): Promise<Ref[]> {
    return this.with((r) => r.refs.list(fromText(prefix)).flatMap((x) => (x.oid === null ? [] : [{ name: toText(x.name), oid: x.oid, symbolicTarget: x.symref === undefined ? null : toText(x.symref) }])));
  }
  /** Set a ref. With `expected` only if it has that value now; null stands for "must be new". */
  async updateRef(name: string, oid: string, o: { expected?: string | null; message?: string } = {}): Promise<void> {
    const old = o.expected === undefined ? [] : [o.expected ?? ""];
    await this.run(["update-ref", ...(o.message ? ["-m", o.message] : []), name, oid, ...old]);
  }
  /** Delete a ref, with `expected` only if it has that value. */
  async deleteRef(name: string, expected?: string): Promise<void> {
    await this.run(["update-ref", "-d", name, ...list(expected)]);
  }
  /** Full id of any revision expression; null when it names nothing. */
  async resolve(revision: string): Promise<string | null> {
    return this.with((r) => revisions(r).find(fromText(revision), { quiet: true })?.oid ?? null);
  }

  // ---- combining work

  private async conflicted(): Promise<string[]> {
    return (await this.text("diff", "--name-only", "--diff-filter=U", "-z", "--no-relative")).split("\0").filter(Boolean);
  }
  /** Merge other branches into the current one. Conflicts are left in the files and listed. */
  async merge(revision: string | readonly string[], o: MergeOptions = {}): Promise<MergeOutcome> {
    const args = ["merge", "--no-edit", "--no-stat"];
    if (o.message !== undefined) args.push("-m", o.message);
    if (o.fastForward === "never") args.push("--no-ff");
    if (o.fastForward === "only") args.push("--ff-only");
    if (o.squash) args.push("--squash");
    if (o.noCommit) args.push("--no-commit");
    if (o.strategy) args.push(`--strategy=${o.strategy}`);
    for (const x of o.strategyOptions ?? []) args.push(`--strategy-option=${x}`);
    if (o.allowUnrelatedHistories) args.push("--allow-unrelated-histories");
    const before = await this.resolve("HEAD");
    const r = await this.run([...args, ...list(revision)], { accept: "any" });
    const head = await this.resolve("HEAD");
    if (r.exitCode === 0) {
      const status = o.squash ? "squashed" : head === before ? (o.noCommit && (await this.resolve("MERGE_HEAD")) !== null ? "merged" : "up-to-date") : (await this.show("HEAD")).parents.length > 1 ? "merged" : "fast-forward";
      return { status, head, conflicts: [] };
    }
    const conflicts = await this.conflicted();
    if (conflicts.length) return { status: "conflicts", head, conflicts };
    throw new GitCommandError(args, r);
  }
  private async sequence(args: string[], o: Stoppable = {}): Promise<SequenceOutcome> {
    const r = await this.run(args, { ...stop(o), accept: "any", env: { GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":" } });
    const head = await this.resolve("HEAD");
    if (r.exitCode === 0) return { status: "done", head, conflicts: [] };
    const conflicts = await this.conflicted();
    if (conflicts.length) return { status: "conflicts", head, conflicts };
    throw new GitCommandError(args, r);
  }
  /** Move the commits of the current branch, or `branch`, on top of another one. */
  rebase(upstream: string, o: { onto?: string; branch?: string; autosquash?: boolean; rebaseMerges?: boolean; updateRefs?: boolean; exec?: string } = {}): Promise<SequenceOutcome> {
    const args = ["rebase", "--quiet"];
    if (o.onto) args.push(`--onto=${o.onto}`);
    if (o.autosquash) args.push("--autosquash");
    if (o.rebaseMerges) args.push("--rebase-merges");
    if (o.updateRefs) args.push("--update-refs");
    if (o.exec) args.push(`--exec=${o.exec}`);
    return this.sequence([...args, upstream, ...list(o.branch)]);
  }
  /** Apply the changes of other commits here. */
  cherryPick(revision: string | readonly string[], o: { recordOrigin?: boolean; mainline?: number; noCommit?: boolean } = {}): Promise<SequenceOutcome> {
    return this.sequence(["cherry-pick", ...(o.recordOrigin ? ["-x"] : []), ...(o.mainline ? [`--mainline=${o.mainline}`] : []), ...(o.noCommit ? ["--no-commit"] : []), ...list(revision)]);
  }
  /** Commit the opposite of earlier commits. */
  revert(revision: string | readonly string[], o: { mainline?: number; noCommit?: boolean } = {}): Promise<SequenceOutcome> {
    return this.sequence(["revert", "--no-edit", ...(o.mainline ? [`--mainline=${o.mainline}`] : []), ...(o.noCommit ? ["--no-commit"] : []), ...list(revision)]);
  }
  /** Go on with, skip a step of, or give up an operation that stopped on conflicts. */
  resume(what: "merge" | "rebase" | "cherry-pick" | "revert" | "am", action: "continue" | "skip" | "abort" | "quit" = "continue"): Promise<SequenceOutcome> {
    return this.sequence([what, `--${action}`]);
  }

  /** Put changes aside, to be brought back with `stashApply`. */
  async stash(o: { message?: string; includeUntracked?: boolean; keepIndex?: boolean; staged?: boolean; paths?: readonly string[] } = {}): Promise<void> {
    const args = ["stash", "push", "--quiet"];
    if (o.message !== undefined) args.push("--message", o.message);
    if (o.includeUntracked) args.push("--include-untracked");
    if (o.keepIndex) args.push("--keep-index");
    if (o.staged) args.push("--staged");
    await this.run([...args, ...paths(o.paths)]);
  }
  /** What was put aside, latest first. */
  async stashes(): Promise<StashEntry[]> {
    if ((await this.resolve("refs/stash")) === null) return [];
    return rows(await this.text("stash", "list", "--format=%H%x00%ct%x00%gs")).map((l, index) => {
      const [oid, time, message] = l.split("\0") as [string, string, string];
      return { index, oid, message, date: new Date(Number(time) * 1000) };
    });
  }
  /** Bring changes back; `drop` forgets them once that worked. */
  async stashApply(index = 0, o: { drop?: boolean; restoreIndex?: boolean } = {}): Promise<SequenceOutcome> {
    return this.sequence(["stash", o.drop ? "pop" : "apply", "--quiet", ...(o.restoreIndex ? ["--index"] : []), `stash@{${index}}`]);
  }
  /** Forget changes that were put aside. */
  async stashDrop(index = 0): Promise<void> {
    await this.run(["stash", "drop", "--quiet", `stash@{${index}}`]);
  }

  // ---- other repositories

  /** Every remote with its URLs and refspecs. */
  async remotes(): Promise<Remote[]> {
    const names = rows(await this.text("remote"));
    return Promise.all(
      names.map(async (name) => ({
        name,
        url: (await this.text("remote", "get-url", name)).trim(),
        pushUrl: (await this.text("remote", "get-url", "--push", name)).trim(),
        fetch: await this.getConfigAll(`remote.${name}.fetch`),
      })),
    );
  }
  /** Name another repository. `fetch` gets its branches. */
  async addRemote(name: string, url: string): Promise<void> {
    await this.run(["remote", "add", "--", name, url]);
  }
  /** Remove a remote with its remote-tracking branches. */
  async removeRemote(name: string): Promise<void> {
    await this.run(["remote", "remove", name]);
  }
  /** Change where a remote is, with `push` only for pushing. */
  async setRemoteUrl(name: string, url: string, o: { push?: boolean } = {}): Promise<void> {
    await this.run(["remote", "set-url", ...(o.push ? ["--push"] : []), "--", name, url]);
  }
  /** Get commits and update remote-tracking branches. Returns the refs that changed. */
  async fetch(o: FetchOptions = {}): Promise<RefUpdate[]> {
    const args = ["fetch", "--porcelain", "--no-progress"];
    if (o.prune) args.push("--prune");
    if (o.tags !== undefined) args.push(o.tags ? "--tags" : "--no-tags");
    if (o.depth) args.push(`--depth=${o.depth}`);
    if (o.unshallow) args.push("--unshallow");
    if (o.force) args.push("--force");
    if (o.all) args.push("--all");
    else if (o.refspecs?.length) args.push(o.remote ?? "origin", ...o.refspecs);
    else if (o.remote) args.push(o.remote);
    const r = await this.run(args, { accept: [0, 1], ...stop(o) });
    const from = await this.fetchSources(o);
    const flags: Record<string, RefUpdate["status"]> = { " ": "updated", "+": "forced", "-": "deleted", t: "tag", "*": "new", "!": "rejected", "=": "up-to-date" };
    const out = rows(r.stdout).map((l): RefUpdate => {
      const [oldOid, newOid, to] = l.slice(2).split(" ") as [string, string, string];
      return { from: from(to), to, status: flags[l[0]!] ?? "updated", oldOid: isNull(oldOid) ? null : oldOid, newOid: isNull(newOid) ? null : newOid };
    });
    if (r.exitCode !== 0 && !out.some((u) => u.status === "rejected")) throw new GitCommandError(args, r);
    return out;
  }
  /** Says which ref of the remote one of ours was fetched from. */
  private async fetchSources(o: FetchOptions): Promise<(to: string) => string | null> {
    const asked = parseRefspecs((o.refspecs ?? []).map(fromText), "fetch");
    // Those without a place of their own are reported as FETCH_HEAD, one after the other.
    const loose = asked.filter((s) => s.dst === null && !s.negative).map((s) => s.src);
    const configured = (await this.remotes()).filter((r) => o.all || !o.remote || r.name === o.remote).flatMap((r) => parseRefspecs(r.fetch.map(fromText), "fetch"));
    const full = asked.map((s) => ({ ...s, dst: s.dst === null || s.dst.startsWith("refs/") ? s.dst : `refs/${/^(heads|tags|remotes)\//.test(s.dst) ? "" : "heads/"}${s.dst}` }));
    return (to) => {
      const name = fromText(to);
      const src = name === "FETCH_HEAD" ? (loose.shift() ?? "HEAD") : (sourcesOf([...full, ...configured], name)[0] ?? (name.startsWith("refs/tags/") ? name : null));
      return src === null ? null : toText(src);
    };
  }
  /** Fetch, then merge or rebase onto the upstream. */
  async pull(o: PullOptions = {}): Promise<SequenceOutcome> {
    const args = ["pull", "--quiet", "--no-edit", o.rebase ? "--rebase" : "--no-rebase", ...(o.fastForwardOnly ? ["--ff-only"] : [])];
    if (o.remote || o.branch) args.push(o.remote ?? "origin", ...list(o.branch));
    return this.sequence(args, o);
  }
  /** Send refs. Refused updates come back with status "rejected" and a reason. */
  async push(o: PushOptions = {}): Promise<RefUpdate[]> {
    const args = ["push", "--porcelain", "--no-progress"];
    if (o.force) args.push(o.force === "lease" ? "--force-with-lease" : "--force");
    if (o.tags) args.push("--tags");
    if (o.setUpstream) args.push("--set-upstream");
    if (o.delete) args.push("--delete");
    if (o.atomic) args.push("--atomic");
    if (o.dryRun) args.push("--dry-run");
    for (const p of o.pushOptions ?? []) args.push(`--push-option=${p}`);
    if (o.remote || o.refspecs?.length) args.push(o.remote ?? "origin", ...(o.refspecs ?? []));
    const r = await this.run(args, { accept: [0, 1], ...stop(o) });
    const flags: Record<string, RefUpdate["status"]> = { " ": "updated", "+": "forced", "-": "deleted", "*": "new", "!": "rejected", "=": "up-to-date" };
    const out = this.with((repo) => {
      const find = (name: string | undefined): string | null => (name ? (revisions(repo).find(fromText(name), { quiet: true })?.oid ?? null) : null);
      return rows(r.stdout).flatMap((l): RefUpdate[] => {
        const m = /^([ +*=!-])\t([^:\t]*):([^\t]*)\t(.*)$/.exec(l);
        if (!m) return [];
        const [, flag, from, to, summary] = m as unknown as [string, string, string, string, string];
        const reason = flag === "!" ? /\((.*)\)$/.exec(summary)?.[1] : undefined;
        const newOid = find(from);
        const oldOid = flag === "=" ? newOid : find(/^([0-9a-f]+)\.\./.exec(summary)?.[1]);
        return [{ from: from || null, to, status: flags[flag]!, oldOid, newOid, ...(reason !== undefined ? { reason } : {}) }];
      });
    });
    if (r.exitCode !== 0 && !out.some((u) => u.status === "rejected")) throw new GitCommandError(args, r);
    return out;
  }

  // ---- configuration

  /** Last value of a setting, from every configuration file that applies. */
  async getConfig(key: string): Promise<string | null> {
    return this.with((r) => {
      const v = r.config.get(fromText(key));
      return v === null ? null : toText(v);
    });
  }
  /** Every value of a setting that can have several. */
  async getConfigAll(key: string): Promise<string[]> {
    return this.with((r) => r.config.all(fromText(key)).map((e) => toText(e.value ?? "")));
  }
  /** Change a setting of this repository, or with `global` of the user. */
  async setConfig(key: string, value: string | number | boolean, o: { global?: boolean } = {}): Promise<void> {
    await this.run(["config", "set", ...(o.global ? ["--global"] : []), "--", key, String(value)]);
  }
  /** Remove a setting. */
  async unsetConfig(key: string, o: { global?: boolean } = {}): Promise<void> {
    await this.run(["config", "unset", "--all", ...(o.global ? ["--global"] : []), "--", key], { accept: [0, 5] });
  }

  // ---- objects

  /** Type and content of any object, by id or by any other name. */
  async readObject(revision: string): Promise<GitObject> {
    return this.with((r) => {
      const oid = revisions(r).get(fromText(revision));
      const o = r.odb.read(oid);
      return { oid, type: o.type, data: o.data };
    });
  }
  /** A file's content in a revision; use "" for the staged version. */
  async readFile(revision: string, path: string): Promise<Uint8Array> {
    const o = await this.readObject(`${revision}:${path}`);
    if (o.type !== "blob") throw new GitError("OBJECT_TYPE_MISMATCH", `${path} is not a file in ${revision}`);
    return o.data;
  }
  /** A file's content in a revision, read as UTF-8. */
  async readTextFile(revision: string, path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(revision, path));
  }
  /** Entries of a directory in a revision. */
  async listTree(revision = "HEAD", o: { path?: string; recursive?: boolean; sizes?: boolean } = {}): Promise<TreeItem[]> {
    return this.with((r) => {
      const out: TreeItem[] = [];
      const spec = o.path ? `${revision}:${o.path.replace(/\/$/, "")}` : revision;
      const visit = (oid: string, base: string): void => {
        for (const e of r.tree(oid)) {
          const kind = e.mode & 0o170000;
          const type = kind === 0o040000 ? "tree" : kind === 0o160000 ? "commit" : "blob";
          const path = base + toText(e.name);
          if (type === "tree" && o.recursive) visit(e.oid, path + "/");
          else out.push({ path, mode: e.mode, type, oid: e.oid, size: type === "blob" && o.sizes ? r.odb.info(e.oid).size : null });
        }
      };
      visit(revisions(r).tree(fromText(spec)), o.path ? o.path.replace(/\/$/, "") + "/" : "");
      return out;
    });
  }
  /** Store content and return its id. */
  async writeBlob(data: string | Uint8Array): Promise<string> {
    return this.with((r) => r.odb.write("blob", typeof data === "string" ? textBytes(data) : data));
  }
  /** Store one directory level; `path` is a plain name here. */
  async writeTree(items: readonly { path: string; mode?: number; oid: string }[]): Promise<string> {
    const entries = items.map((i) => ({ name: fromText(i.path), mode: i.mode ?? 0o100644, oid: i.oid })).sort(compareTreeEntries);
    return this.with((r) => r.odb.write("tree", encodeTree(entries)));
  }

  // ---- the rest

  /** The main work tree and those that were added. */
  async worktrees(): Promise<Worktree[]> {
    const out: Worktree[] = [];
    for (const block of (await this.text("worktree", "list", "--porcelain", "-z")).split("\0\0")) {
      if (block === "") continue;
      const w: Worktree = { path: "", head: null, branch: null, bare: false, detached: false, locked: null, prunable: null };
      for (const l of block.split("\0")) {
        const sp = l.indexOf(" ");
        const key = sp < 0 ? l : l.slice(0, sp);
        const v = sp < 0 ? "" : l.slice(sp + 1);
        if (key === "worktree") w.path = v;
        else if (key === "HEAD") w.head = isNull(v) ? null : v;
        else if (key === "branch") w.branch = v.replace(/^refs\/heads\//, "");
        else if (key === "bare" || key === "detached") w[key] = true;
        else if (key === "locked" || key === "prunable") w[key] = v;
      }
      out.push(w);
    }
    return out;
  }
  /** Check out another branch in a directory of its own. */
  async addWorktree(path: string, o: { branch?: string; create?: boolean; startPoint?: string; detach?: boolean } = {}): Promise<Repo> {
    const args = ["worktree", "add", "--quiet", ...(o.detach ? ["--detach"] : []), ...(o.create && o.branch ? ["-b", o.branch] : []), path];
    if (o.startPoint) args.push(o.startPoint);
    else if (o.branch && !o.create) args.push(o.branch);
    await this.run(args);
    return Repo.open(this.git, toText(resolve(fromText(this.directory), fromText(path))));
  }
  /** Remove an added work tree; `force` takes changes in it along. */
  async removeWorktree(path: string, o: { force?: boolean } = {}): Promise<void> {
    await this.run(["worktree", "remove", ...(o.force ? ["--force"] : []), path]);
  }
  /** Submodules with the commit that is recorded for each, and whether it is checked out. */
  async submodules(): Promise<Submodule[]> {
    const lines = rows(await this.text("submodule", "status"));
    const file = `${this.workTree ?? "."}/.gitmodules`;
    const { stdout } = await this.run(["config", "get", "--all", "--show-names", "--null", "--regexp", "--file", file, "^submodule\\..*\\.path$"], { accept: "any" });
    const names = new Map(
      stdout
        .split("\0")
        .filter(Boolean)
        .map((l) => [l.slice(l.indexOf("\n") + 1), l.slice("submodule.".length, l.indexOf("\n") - ".path".length)]),
    );
    return Promise.all(
      lines.map(async (l) => {
        const m = /^([ +U-])([0-9a-f]+) (.*?)(?: \(.*\))?$/.exec(l)!;
        const path = m[3]!;
        const name = names.get(path) ?? path;
        const states = { " ": "current", "+": "different", "-": "uninitialized", U: "conflicted" } as const;
        return { name, path, url: await this.getConfig(`submodule.${name}.url`), recorded: (await this.resolve(`:${path}`)) ?? m[2]!, state: states[m[1] as " " | "+" | "-" | "U"] };
      }),
    );
  }
  /** Check out the recorded commits; `init` sets up new submodules first. */
  async updateSubmodules(o: { init?: boolean; recursive?: boolean; paths?: readonly string[] } = {}): Promise<void> {
    await this.run(["submodule", "--quiet", "update", ...(o.init ? ["--init"] : []), ...(o.recursive ? ["--recursive"] : []), ...paths(o.paths)]);
  }
  /** Files of a revision as a tar or zip archive. */
  async archive(revision = "HEAD", o: { format?: "tar" | "zip" | "tar.gz"; prefix?: string; paths?: readonly string[] } = {}): Promise<Uint8Array> {
    return (await this.run(["archive", `--format=${o.format ?? "tar"}`, ...(o.prefix ? [`--prefix=${o.prefix}`] : []), revision, ...(o.paths ?? [])])).stdoutBytes;
  }
  /** Tidy up: pack loose objects and drop what nothing needs. */
  async gc(o: { aggressive?: boolean; prune?: string } = {}): Promise<void> {
    await this.run(["gc", "--quiet", ...(o.aggressive ? ["--aggressive"] : []), ...(o.prune ? [`--prune=${o.prune}`] : [])]);
  }
  /** Check every object; the list is empty for a healthy repository. */
  async fsck(): Promise<string[]> {
    const r = await this.run(["fsck", "--full", "--no-dangling", "--no-progress"], { accept: "any" });
    return rows(r.stdout + r.stderr);
  }
}
