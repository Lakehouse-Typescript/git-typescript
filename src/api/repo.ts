import { Repository } from "../repository.js";
import { isFolded } from "../index/index.js";
import { revisions } from "../revision/parse.js";
import { gitlinks } from "../submodule/links.js";
import { inspectGitlink } from "../submodule/repo.js";
import { FetchHead } from "../transport/fetch-head.js";
import { localName, LOOKUP } from "../transport/ref-map.js";
import { expandFetchTags, parseRefspecs, sourcesOf } from "../transport/refspec.js";
import { remotesOf } from "../transport/remote.js";
import { bin, decodeUtf8, fromText, textBytes, toText } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { MemoryOutput } from "../util/io.js";
import { isAbs, resolve } from "../util/paths.js";
import { DOT_GITATTRIBUTES, DOT_GITIGNORE, DOT_GITMODULES, DOT_MAILMAP, isDotName, isHfsDotGit, isNtfsDotGit } from "../util/dotgit.js";
import { isNullOid, isOid } from "../objects/hash.js";
import { canonMode, compareTreeEntries, encodeTree, MODE_EXEC, MODE_FILE, MODE_GITLINK, MODE_LINK, MODE_TREE, modeType } from "../objects/tree.js";
import { decodeText } from "../worktree/convert.js";
import { normalize } from "../worktree/pathspec.js";
import { count, list, nonempty, only, PATH_ENV, pathspecs, plain, when, type Paths } from "./args.js";
import { GitCommandError, RefsRejectedError } from "./command-error.js";
import type { Git, RunOptions, Stoppable } from "./git.js";
import type { CherryPickOptions, CommitOptions, DescribeOptions, DiffRequest, FetchOptions, LogOptions, MergeOptions, PullOptions, PushOptions, RebaseOptions, RevertOptions, StashOptions, StatusOptions } from "./options.js";
import { COMMIT_FORMAT, isNull, parseCommits, parseDiff, parseGrep, parsePath, parseSignature, parseStatus, RECORD_END } from "./parse.js";
import { busy, inTurn } from "./queue.js";
import type {
  BlameLine,
  Branch,
  CommandResult,
  Commit,
  Conflict,
  ConflictSide,
  FileDiff,
  GitObject,
  GrepMatch,
  MergeOutcome,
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

const rows = (s: string): string[] => s.split("\n").filter((l) => l !== "");
/** The conflicts that a command has left behind, or its failure when it stopped for another reason. */
const stoppedByConflicts = (r: CommandResult): boolean => r.code === "MERGE_CONFLICT";

/** update-ref interprets a zero target as deletion and a zero old id on deletion as unconditional. */
function refValue(value: string): string {
  nonempty("a ref value", value);
  if ((value.length === 40 || value.length === 64) && isNullOid(value)) {
    throw new GitError("INVALID_ARGUMENT", "expected a nonzero object id or revision");
  }
  return value;
}

/** A literal name in a tree or the index, relative to the directory opened by the caller. */
function repositoryPath(r: Repository, path: string): string {
  const name = fromText(nonempty("a path", path));
  const full = isAbs(name) ? r.tryRepoPath(name) : normalize(r.prefix + name);
  if (full === null) throw new GitError("INVALID_ARGUMENT", `'${path}' is outside the repository`);
  // A trailing slash, "." or ".." still requires a directory after normalization.
  return full && !full.endsWith("/") && /(^|\/)\.{0,2}$/.test(name) ? full + "/" : full;
}

/** Keep a literal file name separate from revision syntax, including index stages like ":2:f". */
function objectAtPath(r: Repository, revision: string, path: string): string {
  const key = repositoryPath(r, path);
  if (revision === "") {
    const entry = r.readIndex().get(key);
    if (!entry || isFolded(entry)) throw new GitError("REVISION_NOT_FOUND", `path '${path}' is not in the index at stage 0`);
    return entry.oid;
  }
  const tree = revisions(r).tree(fromText(revision));
  const entry = r.treeEntry(tree, key);
  if (!entry) throw new GitError("REVISION_NOT_FOUND", `path '${path}' does not exist in '${revision}'`);
  return entry.oid;
}

/**
 * One repository. Paths are relative to the directory it was opened in, and stand for themselves: `{ pathspec }` is
 * for patterns. Calls that change something wait for each other, so they can be made side by side; `run` starts at once.
 */
export class Repo {
  private constructor(
    readonly git: Git,
    readonly directory: string,
    readonly gitDir: string,
    /** What all work trees share. The same as `gitDir` in the main one. */
    readonly commonDir: string,
    /** Null for bare repositories. */
    readonly workTree: string | null,
    readonly objectFormat: "sha1" | "sha256",
  ) {}

  static open(git: Git, directory: string): Repo {
    const ctx = git.context({ cwd: directory });
    try {
      if (!ctx.fs.stat(ctx.cwd)) throw new GitError("NOT_FOUND", `no such directory: ${directory}`);
      const r = Repository.discover(ctx);
      return new Repo(git, directory, toText(r.gitDir), toText(r.commonDir), r.workTree === null ? null : toText(r.workTree), r.algo.name);
    } finally {
      ctx.release();
    }
  }

  /** Run any git command here. */
  run(args: readonly string[], o: RunOptions = {}): Promise<CommandResult> {
    return this.git.run(args, this.here(o));
  }
  /** Run a git command here and read its output while it is written. */
  stream(args: readonly string[], o: Omit<RunOptions, "accept"> = {}): ReadableStream<Uint8Array> {
    return this.git.stream(args, this.here(o));
  }
  private here<T extends RunOptions>(o: T): T {
    return { ...o, cwd: o.cwd === undefined ? this.directory : toText(resolve(fromText(this.directory), fromText(o.cwd))) };
  }
  /** Make a change once the ones before it are done. */
  private change<T>(work: () => Promise<T>, { signal }: Stoppable = {}): Promise<T> {
    return inTurn(this.git.platform, this.commonDir, work, signal);
  }
  private async do(args: readonly string[], o: RunOptions = {}): Promise<void> {
    await this.change(() => this.run(args, o), o);
  }
  /** The same for what goes on with other repositories, which may take its time while work goes on here. */
  private exchange<T>(work: () => Promise<T>, { signal }: Stoppable = {}): Promise<T> {
    return inTurn(this.git.platform, `${this.commonDir} remotes`, work, signal);
  }
  /** Run something that refreshes the index on the way. It leaves that out while the index is being changed. */
  private lookResult(args: readonly string[]): Promise<CommandResult> {
    if (busy(this.git.platform, this.commonDir)) return this.run(args, { env: { ...PATH_ENV, GIT_OPTIONAL_LOCKS: "0" } });
    return this.change(() => this.run(args, { env: PATH_ENV }));
  }
  private async look(args: readonly string[]): Promise<string> {
    return (await this.lookResult(args)).stdout;
  }
  private async text(...args: string[]): Promise<string> {
    return (await this.run(args)).stdout;
  }
  /** Fresh view of the repository for direct object access. */
  private with<T>(f: (r: Repository) => T): T {
    const ctx = this.git.context({ cwd: this.directory });
    try {
      return f(Repository.discover(ctx));
    } catch (e) {
      if (!(e instanceof ExitError) || !(ctx.stderr instanceof MemoryOutput)) throw e;
      throw new GitError(ctx.failure ?? "FATAL", toText(ctx.stderr.text()).trim(), { exitCode: e.status });
    } finally {
      ctx.release();
    }
  }

  // ---- work tree and index

  /** What changed: staged, not staged, untracked, in conflict; and how the branch compares with its upstream. */
  async status(o: StatusOptions = {}): Promise<Status> {
    const args = ["status", "--porcelain=v2", "-z", "--branch", "--show-stash", "--ahead-behind", `--untracked-files=${o.untracked ?? "normal"}`];
    if (o.ignored) args.push("--ignored");
    return parseStatus(await this.look([...args, ...only(o.paths)]));
  }
  /** Stage files; without paths, everything that changed. */
  async add(what?: Paths, o: { force?: boolean | undefined; intentToAdd?: boolean | undefined; updateOnly?: boolean | undefined } = {}): Promise<void> {
    const args = ["add"];
    if (o.force) args.push("--force");
    if (o.intentToAdd) args.push("--intent-to-add");
    if (o.updateOnly) args.push("--update");
    else if (what === undefined) args.push("--all");
    await this.do([...args, ...only(what)], { env: PATH_ENV });
  }
  /** Remove files from the index and from disk; with `cached` from the index only. */
  async remove(what: Paths, o: { cached?: boolean | undefined; force?: boolean | undefined; recursive?: boolean | undefined } = {}): Promise<void> {
    await this.do(["rm", "--quiet", ...(o.cached ? ["--cached"] : []), ...(o.force ? ["--force"] : []), ...(o.recursive ? ["-r"] : []), ...only(what)], { env: PATH_ENV });
  }
  /** Rename or move tracked files. */
  async move(from: string | readonly string[], to: string, o: { force?: boolean | undefined } = {}): Promise<void> {
    await this.do(["mv", ...(o.force ? ["--force"] : []), "--", ...list(from), to]);
  }
  /** Bring files back from the index, or with `source` from a revision. */
  async restore(what: Paths, o: { staged?: boolean | undefined; workTree?: boolean | undefined; source?: string | undefined } = {}): Promise<void> {
    const args = ["restore"];
    if (o.staged) args.push("--staged");
    if (o.workTree ?? !o.staged) args.push("--worktree");
    if (o.source !== undefined) args.push(`--source=${nonempty("source", o.source)}`);
    await this.do([...args, ...only(what)], { env: PATH_ENV });
  }
  /** Point the branch at another commit. "soft" keeps index and files, "mixed" keeps the files, "hard" keeps neither. */
  async reset(to = "HEAD", mode: "soft" | "mixed" | "hard" | "merge" | "keep" = "mixed"): Promise<void> {
    await this.do(["reset", "--quiet", `--${mode}`, ...plain("a revision", to), "--"]);
  }
  /** Remove untracked files; returns what was removed. */
  async clean(o: { directories?: boolean | undefined; ignored?: boolean | undefined; dryRun?: boolean | undefined; paths?: Paths | undefined } = {}): Promise<string[]> {
    const args = ["-c", "core.quotePath=false", "clean", o.dryRun ? "--dry-run" : "--force", ...(o.directories ? ["-d"] : []), ...(o.ignored ? ["-x"] : [])];
    const prefix = o.dryRun ? "Would remove " : "Removing ";
    const paths = only(o.paths);
    const { stdout } = await this.change(() => this.run([...args, ...paths], { env: PATH_ENV }));
    return rows(stdout).filter((l) => l.startsWith(prefix)).map((l) => parsePath(l.slice(prefix.length)));
  }
  /** Tracked files. */
  async listFiles(o: { paths?: Paths | undefined } = {}): Promise<string[]> {
    const { stdout } = await this.run(["ls-files", "-z", ...only(o.paths)], { env: PATH_ENV });
    return stdout.split("\0").filter(Boolean);
  }

  // ---- history

  /** Commit what is staged, or with `all` every change in tracked files. Rejects with NOTHING_TO_COMMIT when there is nothing. */
  async commit(o: CommitOptions | string): Promise<Commit> {
    const c = typeof o === "string" ? { message: o } : o;
    const { message, signal } = c;
    const args = ["commit", "--quiet"];
    args.push(message === undefined ? "--no-edit" : "--file=-");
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
    const paths = only(c.paths);
    return this.change(async () => {
      await this.run([...args, ...paths], { stdin: message ?? "", env: paths.length ? { ...PATH_ENV, ...env } : env, signal });
      return this.show("HEAD");
    }, { signal });
  }

  private logArgs(o: LogOptions): string[] {
    const args = ["log", `--format=${COMMIT_FORMAT}`, "--date=raw", "--encoding=UTF-8", "--decorate=full", "--no-show-signature", "--no-color"];
    if (o.maxCount !== undefined) args.push(`--max-count=${count("maxCount", o.maxCount)}`);
    if (o.skip !== undefined) args.push(`--skip=${count("skip", o.skip)}`);
    if (o.maxCountOldest !== undefined) {
      if (o.maxCount !== undefined || o.skip) throw new GitError("INVALID_ARGUMENT", "use maxCountOldest separately from maxCount and skip");
      args.push(`--max-count-oldest=${count("maxCountOldest", o.maxCountOldest)}`);
    }
    if (o.since) args.push(`--since=${when(o.since)}`);
    if (o.until) args.push(`--until=${when(o.until)}`);
    if (o.author) args.push(`--author=${o.author}`);
    if (o.grep) args.push(`--grep=${o.grep}`);
    if (o.firstParent) args.push("--first-parent");
    if (o.noMerges) args.push("--no-merges");
    if (o.all) args.push("--all");
    if (o.follow !== undefined) args.push(o.follow ? "--follow" : "--no-follow");
    if (o.order) args.push(`--${o.order}-order`);
    if (o.reverse) args.push("--reverse");
    return [...args, ...plain("a revision", o.revisions), "--", ...pathspecs(o.paths)];
  }
  /** Commits, newest first. */
  async log(o: LogOptions = {}): Promise<Commit[]> {
    const { signal } = o;
    const result = await this.run(this.logArgs(o), { env: PATH_ENV, signal });
    signal?.throwIfAborted();
    return parseCommits(result.stdout);
  }
  /** Like `log`, one commit after the other while history is read, for long ones. */
  walk(o: LogOptions = {}): AsyncGenerator<Commit, void> {
    // Capture mutable arrays, patterns and dates now. Start reading only on next().
    try {
      return this.walkCommits(this.logArgs(o), o.signal);
    } catch (error) {
      return (async function* () { throw error; })();
    }
  }
  private async *walkCommits(args: string[], signal?: AbortSignal): AsyncGenerator<Commit, void> {
    signal?.throwIfAborted();
    const reader = this.stream(args, { env: PATH_ENV, signal }).getReader();
    let rest = "";
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        rest += bin(r.value);
        const end = rest.lastIndexOf(RECORD_END) + RECORD_END.length;
        if (end < RECORD_END.length) continue;
        for (const commit of parseCommits(toText(rest.slice(0, end)))) {
          signal?.throwIfAborted();
          yield commit;
        }
        rest = rest.slice(end);
      }
      signal?.throwIfAborted();
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  /** One commit. */
  async show(revision = "HEAD"): Promise<Commit> {
    const [c] = await this.log({ revisions: `${revision}^{commit}`, maxCount: 1 });
    if (!c) throw new GitError("REVISION_NOT_FOUND", `no such commit: ${revision}`);
    return c;
  }

  private diffArgs(o: DiffRequest): string[] {
    const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--full-index", "--default-prefix", "--no-relative", "--submodule=short"];
    args.push(o.copies ? "--find-copies" : o.renames === false ? "--no-renames" : "--find-renames");
    if (o.context !== undefined) args.push(`--unified=${o.context}`);
    if (o.algorithm) args.push(`--diff-algorithm=${o.algorithm}`);
    if (o.ignoreWhitespace) args.push(o.ignoreWhitespace === "all" ? "--ignore-all-space" : o.ignoreWhitespace === "change" ? "--ignore-space-change" : "--ignore-space-at-eol");
    if (o.staged) args.push("--cached");
    return args;
  }
  private diffTail(o: DiffRequest): string[] {
    const from = o.to === undefined ? o.from : (o.from ?? "HEAD");
    return [...plain("a revision", from), ...plain("a revision", o.to), "--", ...pathspecs(o.paths)];
  }
  /** Changes as data. Defaults to unstaged changes, like `git diff`. A file in conflict is compared with our side of it. */
  async diff(o: DiffRequest = {}): Promise<FileDiff[]> {
    const plainly = !o.staged && o.from === undefined && o.to === undefined;
    return parseDiff(await this.look([...this.diffArgs(o), ...(plainly ? ["--ours"] : []), "--raw", "-z", "--no-abbrev", "--patch", ...this.diffTail(o)]));
  }
  /** A UTF-8 patch. Rejects with INVALID_ENCODING if decoding would lose bytes. */
  async patch(o: DiffRequest = {}): Promise<string> {
    const text = decodeText(await this.patchBytes(o), "UTF-8");
    if (text === null) throw new GitError("INVALID_ENCODING", "patch contains invalid UTF-8, use repo.patchBytes() to preserve the original bytes");
    return text;
  }
  /** The exact patch bytes for apply, including lines in other encodings. */
  async patchBytes(o: DiffRequest = {}): Promise<Uint8Array> {
    const result = await this.lookResult([...this.diffArgs(o), "--patch", "--binary", ...this.diffTail(o)]);
    return result.stdoutBytes;
  }
  /** Apply a patch to the files; with `index` to the index as well, with `cached` only there. */
  async apply(patch: string | Uint8Array, o: { index?: boolean | undefined; cached?: boolean | undefined; reverse?: boolean | undefined; threeWay?: boolean | undefined; check?: boolean | undefined } = {}): Promise<void> {
    const args = ["apply"];
    if (o.index) args.push("--index");
    if (o.cached) args.push("--cached");
    if (o.reverse) args.push("--reverse");
    if (o.threeWay) args.push("--3way");
    if (o.check) args.push("--check");
    // Copy before queuing. A Buffer's slice would still share the caller's storage.
    const stdin = typeof patch === "string" ? patch : new Uint8Array(patch);
    await this.do([...args, "-"], { stdin });
  }
  /** Who last changed each line. */
  async blame(path: string, o: { revision?: string | undefined; from?: number | undefined; to?: number | undefined; ignoreWhitespace?: boolean | undefined; detectMoves?: boolean | undefined } = {}): Promise<BlameLine[]> {
    const args = ["blame", "--line-porcelain", "--encoding=UTF-8"];
    if (o.ignoreWhitespace) args.push("-w");
    if (o.detectMoves) args.push("-M");
    if (o.from !== undefined || o.to !== undefined) args.push("-L", `${o.from ?? 1},${o.to ?? ""}`);
    const text = await this.text(...args, ...plain("a revision", o.revision), "--", path);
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
          path: f["filename"] === undefined ? path : parsePath(f["filename"]),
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
  async grep(pattern: string, o: { revision?: string | undefined; paths?: Paths | undefined; ignoreCase?: boolean | undefined; fixed?: boolean | undefined; extended?: boolean | undefined; word?: boolean | undefined } = {}): Promise<GrepMatch[]> {
    const args = ["grep", "-z", "--line-number", "--column", "--no-color", "-I", "--full-name"];
    if (o.ignoreCase) args.push("--ignore-case");
    if (o.word) args.push("--word-regexp");
    args.push(o.fixed ? "--fixed-strings" : o.extended === false ? "--basic-regexp" : "--extended-regexp");
    const { revision } = o;
    const r = await this.run([...args, "-e", pattern, ...plain("a revision", revision), "--", ...pathspecs(o.paths)], { env: PATH_ENV, accept: [0, 1] });
    return parseGrep(r.stdout, revision);
  }
  /** The best common ancestor; null for unrelated histories. */
  async mergeBase(a: string, b: string): Promise<string | null> {
    return (await this.run(["merge-base", ...plain("a revision", [a, b])], { accept: [0, 1] })).stdout.trim() || null;
  }
  /** Whether everything in `ancestor` is also in `descendant`. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.run(["merge-base", "--is-ancestor", ...plain("a revision", [ancestor, descendant])], { accept: [0, 1] })).exitCode === 0;
  }
  /** Readable name such as "v1.2-4-gabc1234"; null when no tag leads there. */
  async describe(revision = "HEAD", o: DescribeOptions = {}): Promise<string | null> {
    if (o.dirty && revision !== "HEAD") throw new GitError("INVALID_ARGUMENT", "dirty is about the files, so it goes with HEAD only");
    const args = ["describe", ...(o.tags ? ["--tags"] : []), ...(o.always ? ["--always"] : []), ...(o.firstParent ? ["--first-parent"] : [])];
    if (o.abbrev !== undefined) args.push(`--abbrev=${o.abbrev}`);
    args.push(...list(o.match).map((p) => `--match=${p}`), ...list(o.exclude).map((p) => `--exclude=${p}`));
    try {
      return (o.dirty ? await this.look([...args, "--dirty"]) : await this.text(...args, ...plain("a revision", revision))).trim();
    } catch (e) {
      if (!(e instanceof GitCommandError) || e.code !== "NOT_FOUND") throw e;
      // Without any tag nobody has looked at the revision.
      if ((await this.resolve(`${revision}^{}`)) === null) throw new GitError("REVISION_NOT_FOUND", `${revision} is not a revision`);
      return null;
    }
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
  async switch(branch: string, o: { create?: boolean | undefined; startPoint?: string | undefined; force?: boolean | undefined; detach?: boolean | undefined; orphan?: boolean | undefined } = {}): Promise<void> {
    const args = ["switch", "--quiet"];
    if (o.force) args.push("--discard-changes");
    if (o.detach) args.push("--detach");
    if (o.orphan) args.push("--orphan");
    else if (o.create) args.push("--create");
    await this.do([...args, ...plain("a branch", branch), ...plain("a start point", o.startPoint)]);
  }
  /** Null while HEAD is detached. */
  async currentBranch(): Promise<string | null> {
    return this.with((r) => {
      const h = r.headRef();
      return h?.startsWith("refs/heads/") ? toText(h.slice(11)) : null;
    });
  }
  /** Local branches; with `remote` those of remotes, with `all` both. */
  async branches(o: { remote?: boolean | undefined; all?: boolean | undefined } = {}): Promise<Branch[]> {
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
  async createBranch(name: string, o: { startPoint?: string | undefined; force?: boolean | undefined; track?: boolean | undefined } = {}): Promise<void> {
    await this.do(["branch", ...(o.force ? ["--force"] : []), ...(o.track === undefined ? [] : [o.track ? "--track" : "--no-track"]), "--", name, ...list(o.startPoint)]);
  }
  /** Rejects with NOT_MERGED when commits would be lost, unless forced. */
  async deleteBranch(name: string | readonly string[], o: { force?: boolean | undefined; remote?: boolean | undefined } = {}): Promise<void> {
    await this.do(["branch", "--quiet", o.force ? "-D" : "-d", ...(o.remote ? ["--remotes"] : []), "--", ...list(name)]);
  }
  /** Rename a branch with its reflog and settings. */
  async renameBranch(from: string, to: string, o: { force?: boolean | undefined } = {}): Promise<void> {
    await this.do(["branch", o.force ? "-M" : "-m", "--", from, to]);
  }
  /** Set the upstream of a branch, or clear it with null. */
  async setUpstream(branch: string, upstream: string | null): Promise<void> {
    await this.do(["branch", "--quiet", upstream === null ? "--unset-upstream" : `--set-upstream-to=${upstream}`, "--", branch]);
  }
  /** All tags, or those that match a pattern such as "v1.*". */
  async tags(o: { pattern?: string | undefined } = {}): Promise<Tag[]> {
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
  async createTag(name: string, o: { target?: string | undefined; message?: string | undefined; sign?: boolean | string | undefined; force?: boolean | undefined } = {}): Promise<void> {
    const args = ["tag"];
    if (o.force) args.push("--force");
    if (o.sign) args.push(o.sign === true ? "--sign" : `--local-user=${o.sign}`);
    if (o.message !== undefined) args.push("--annotate", "--file=-");
    await this.do([...args, "--", name, ...list(o.target)], { stdin: o.message ?? "" });
  }
  /** Delete tags here; `push({ refspecs: ["v1"], delete: true })` does it on the remote. */
  async deleteTag(name: string | readonly string[]): Promise<void> {
    await this.do(["tag", "--delete", "--", ...list(name)]);
  }
  /** Every ref below `prefix`, "refs/" by default. */
  async refs(prefix = "refs/"): Promise<Ref[]> {
    return this.with((r) => r.refs.list(fromText(prefix)).flatMap((x) => (x.oid === null ? [] : [{ name: toText(x.name), oid: x.oid, symbolicTarget: x.symref === undefined ? null : toText(x.symref) }])));
  }
  /** Set a ref. With `expected` only if it has that value now; null stands for "must be new". */
  async updateRef(name: string, oid: string, o: { expected?: string | null | undefined; message?: string | undefined } = {}): Promise<void> {
    const old = o.expected === undefined ? [] : [o.expected === null ? "" : refValue(o.expected)];
    await this.do(["update-ref", ...(o.message ? ["-m", o.message] : []), "--", name, refValue(oid), ...old]);
  }
  /** Delete a ref, with `expected` only if it has that value. */
  async deleteRef(name: string, expected?: string): Promise<void> {
    await this.do(["update-ref", "-d", "--", name, ...(expected === undefined ? [] : [refValue(expected)])]);
  }
  /** Full id of any revision expression; null when it names nothing. */
  async resolve(revision: string): Promise<string | null> {
    return this.with((r) => {
      try {
        return revisions(r).find(fromText(revision), { quiet: true })?.oid ?? null;
      } catch (e) {
        if (e instanceof GitError && e.code === "NO_UPSTREAM") return null;
        throw e;
      }
    });
  }

  // ---- combining work

  private async conflicted(): Promise<string[]> {
    return (await this.text("diff", "--name-only", "--diff-filter=U", "-z", "--no-relative")).split("\0").filter(Boolean);
  }
  /** Merge other branches into the current one. Conflicts are left in the files and listed. */
  async merge(revision: string | readonly string[], o: MergeOptions = {}): Promise<MergeOutcome> {
    const { squash, noCommit, signal } = o;
    const args = ["merge", "--no-edit", "--no-stat"];
    if (o.message !== undefined) args.push("-m", o.message);
    if (o.fastForward === "never") args.push("--no-ff");
    if (o.fastForward === "only") args.push("--ff-only");
    if (squash) args.push("--squash");
    if (noCommit) args.push("--no-commit");
    if (o.strategy) args.push(`--strategy=${o.strategy}`);
    for (const x of list(o.strategyOptions)) args.push(`--strategy-option=${x}`);
    if (o.allowUnrelatedHistories) args.push("--allow-unrelated-histories");
    args.push(...plain("a revision", revision));
    return this.change(async () => {
      const before = await this.resolve("HEAD");
      const r = await this.run(args, { accept: "any", signal });
      const head = await this.resolve("HEAD");
      if (stoppedByConflicts(r)) return { status: "conflicts", head, conflicts: await this.conflicted() };
      if (r.exitCode !== 0) throw new GitCommandError(args, r);
      const status = squash ? "squashed" : head === before ? (noCommit && (await this.resolve("MERGE_HEAD")) !== null ? "merged" : "up-to-date") : (await this.show("HEAD")).parents.length > 1 ? "merged" : "fast-forward";
      return { status, head, conflicts: [] };
    }, { signal });
  }
  private sequence(args: string[], { signal }: Stoppable = {}): Promise<SequenceOutcome> {
    return this.change(async () => {
      const r = await this.run(args, { accept: "any", env: { GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":" }, signal });
      const head = await this.resolve("HEAD");
      if (stoppedByConflicts(r)) return { status: "conflicts", head, conflicts: await this.conflicted() };
      if (r.exitCode !== 0) throw new GitCommandError(args, r);
      return { status: "done", head, conflicts: [] };
    }, { signal });
  }
  /** Move the commits of the current branch, or `branch`, on top of another one. */
  async rebase(upstream: string, o: RebaseOptions = {}): Promise<SequenceOutcome> {
    const args = ["rebase", "--quiet"];
    if (o.onto !== undefined) args.push(`--onto=${nonempty("onto", o.onto)}`);
    if (o.autosquash) args.push("--autosquash");
    if (o.rebaseMerges) args.push("--rebase-merges");
    if (o.updateRefs) args.push("--update-refs");
    if (o.exec) args.push(`--exec=${o.exec}`);
    return this.sequence([...args, ...plain("a revision", upstream), ...plain("a branch", o.branch)], o);
  }
  /** Apply the changes of other commits here. */
  async cherryPick(revision: string | readonly string[], o: CherryPickOptions = {}): Promise<SequenceOutcome> {
    return this.sequence(["cherry-pick", ...(o.recordOrigin ? ["-x"] : []), ...(o.mainline ? [`--mainline=${o.mainline}`] : []), ...(o.noCommit ? ["--no-commit"] : []), ...plain("a revision", revision)], o);
  }
  /** Commit the opposite of earlier commits. */
  async revert(revision: string | readonly string[], o: RevertOptions = {}): Promise<SequenceOutcome> {
    return this.sequence(["revert", "--no-edit", ...(o.mainline ? [`--mainline=${o.mainline}`] : []), ...(o.noCommit ? ["--no-commit"] : []), ...plain("a revision", revision)], o);
  }
  /** Go on with, skip a step of, or give up an operation that stopped on conflicts. */
  resume(what: "merge" | "rebase" | "cherry-pick" | "revert" | "am", action: "continue" | "skip" | "abort" | "quit" = "continue", o: Stoppable = {}): Promise<SequenceOutcome> {
    return this.sequence([what, `--${action}`], o);
  }

  /** The sides of a file in conflict; null when it is in none. Write the result to the file and `add` it. */
  async conflict(path: string): Promise<Conflict | null> {
    return this.with((r) => {
      const name = repositoryPath(r, path);
      const ix = r.readIndex();
      const side = (stage: number): ConflictSide | null => {
        const e = ix.get(name, stage);
        return e ? { oid: e.oid, mode: e.mode, data: (e.mode & 0o170000) === 0o160000 ? new Uint8Array(0) : r.odb.read(e.oid).data } : null;
      };
      const [base, ours, theirs] = [side(1), side(2), side(3)];
      return base || ours || theirs ? { path: toText(name), base, ours, theirs } : null;
    });
  }

  /** Put changes aside, to be brought back with `stashApply`. Null when there were none. */
  async stash(o: StashOptions = {}): Promise<StashEntry | null> {
    const args = ["stash", "push"];
    if (o.message !== undefined) args.push("--message", o.message);
    if (o.includeUntracked) args.push("--include-untracked");
    if (o.keepIndex) args.push("--keep-index");
    if (o.staged) args.push("--staged");
    const paths = only(o.paths);
    return this.change(async () => {
      const before = (await this.stashes()).length;
      await this.run([...args, ...paths], { env: PATH_ENV });
      const now = await this.stashes();
      return now.length > before ? now[0]! : null;
    });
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
  async stashApply(index = 0, o: { drop?: boolean | undefined; restoreIndex?: boolean | undefined } = {}): Promise<SequenceOutcome> {
    return this.sequence(["stash", o.drop ? "pop" : "apply", "--quiet", ...(o.restoreIndex ? ["--index"] : []), `stash@{${index}}`]);
  }
  /** Forget changes that were put aside. */
  async stashDrop(index = 0): Promise<void> {
    await this.do(["stash", "drop", "--quiet", `stash@{${index}}`]);
  }

  // ---- other repositories

  /** Every remote with its URLs and refspecs. */
  async remotes(): Promise<Remote[]> {
    return this.with((repo) =>
      remotesOf(repo)
        .all()
        .sort((a, b) => (a.name < b.name ? -1 : 1))
        .map((r) => ({ name: toText(r.name), url: toText(r.urls[0] ?? ""), pushUrl: toText(r.pushTargets[0] ?? ""), fetch: repo.config.all(`remote.${r.name}.fetch`).map((e) => toText(e.value ?? "")) })),
    );
  }
  /** Name another repository. `fetch` gets its branches. */
  async addRemote(name: string, url: string): Promise<void> {
    await this.do(["remote", "add", "--", ...plain("a name", name), url]);
  }
  /** Remove a remote with its remote-tracking branches. */
  async removeRemote(name: string): Promise<void> {
    await this.do(["remote", "remove", "--", name]);
  }
  /** Change where a remote is, with `push` only for pushing. */
  async setRemoteUrl(name: string, url: string, o: { push?: boolean | undefined } = {}): Promise<void> {
    await this.do(["remote", "set-url", ...(o.push ? ["--push"] : []), "--", name, url]);
  }
  /** Get commits and update remote-tracking branches. Returns the refs that changed, and rejects with a `RefsRejectedError` when some could not. */
  async fetch(o: FetchOptions = {}): Promise<RefUpdate[]> {
    const args = ["fetch", "--porcelain", "--no-progress"];
    if (o.prune) args.push("--prune");
    if (o.tags !== undefined) args.push(o.tags ? "--tags" : "--no-tags");
    if (o.depth !== undefined) args.push(`--depth=${count("depth", o.depth, 1)}`);
    if (o.unshallow) args.push("--unshallow");
    if (o.force) args.push("--force");
    const refspecs = plain("a refspec", o.refspecs);
    const remote = o.remote ?? (refspecs.length ? "origin" : undefined);
    if (o.all) {
      if (remote !== undefined) throw new GitError("INVALID_ARGUMENT", "fetch with all cannot take a remote or refspecs");
      args.push("--all");
    } else args.push(...plain("a remote", remote), ...refspecs);
    // Report the same sources we requested, even if the caller reuses the options.
    const request = { remote, refspecs, all: o.all, signal: o.signal };
    return this.exchange(() => this.fetched(args, request), request);
  }
  private async fetched(args: string[], o: FetchOptions): Promise<RefUpdate[]> {
    const r = await this.run(args, { accept: "any", signal: o.signal });
    if (!r.stdoutBytes.length) return settled(args, r, []);
    const from = await this.fetchSources(o);
    const flags: Record<string, RefUpdate["status"]> = { " ": "updated", "+": "forced", "-": "deleted", t: "tag", "*": "new", "!": "rejected", "=": "up-to-date" };
    const out = rows(r.stdout).map((l): RefUpdate => {
      const [oldOid, newOid, to] = l.slice(2).split(" ") as [string, string, string];
      const u: RefUpdate = { from: from(to), to, status: flags[l[0]!] ?? "updated", oldOid: isNull(oldOid) ? null : oldOid, newOid: isNull(newOid) ? null : newOid };
      // This form leaves out the reason. When it was not about the ref itself, there is an error that tells it.
      if (u.status === "rejected") u.reason = /^error: /m.test(r.stderr) ? "unable to update local ref" : to.startsWith("refs/tags/") ? "would clobber existing tag" : "non-fast-forward";
      return u;
    });
    return settled(args, r, out);
  }
  /** Says which ref of the remote one of ours was fetched from. */
  private async fetchSources(o: FetchOptions): Promise<(to: string) => string | null> {
    const asked = parseRefspecs(expandFetchTags(list(o.refspecs).map(fromText)), "fetch");
    // Those without a place of their own are reported as FETCH_HEAD, one after the other.
    let loose = asked.filter((s) => s.dst === null && !s.negative);
    if (loose.length && asked.some((s) => s.negative)) {
      // The porcelain rows omit the source, and exclusions match the resolved name.
      const fetched = this.with(FetchHead.names);
      loose = loose.filter((s) => LOOKUP.some((expand) => fetched.has(expand(s.src))));
    }
    let next = 0;
    const configured = (await this.remotes()).filter((r) => o.all || !o.remote || r.name === o.remote).flatMap((r) => parseRefspecs(r.fetch.map(fromText), "fetch"));
    const full = asked.map((s) => s.dst === null ? s : { ...s, dst: localName(s.dst) });
    const specs = [...full, ...configured];
    return (to) => {
      const name = fromText(to);
      const src = name === "FETCH_HEAD" ? (loose[next++]?.src ?? "HEAD") : (sourcesOf(specs, name)[0] ?? (name.startsWith("refs/tags/") ? name : null));
      return src === null ? null : toText(src);
    };
  }
  /** Fetch, then merge or rebase onto the upstream. */
  async pull(o: PullOptions = {}): Promise<SequenceOutcome> {
    const args = ["pull", "--quiet", "--no-edit", o.rebase ? "--rebase" : "--no-rebase", ...(o.fastForwardOnly ? ["--ff-only"] : [])];
    if (o.remote !== undefined || o.branch !== undefined) args.push(...plain("a remote", o.remote ?? "origin"), ...plain("a branch", o.branch));
    const stop = { signal: o.signal };
    return this.exchange(() => this.sequence(args, stop), stop);
  }
  /** Send refs. Returns what became of each, and rejects with a `RefsRejectedError` when some were turned down. */
  async push(o: PushOptions = {}): Promise<RefUpdate[]> {
    const args = ["push", "--porcelain", "--no-progress"];
    if (o.force) args.push(o.force === "lease" ? "--force-with-lease" : "--force");
    if (o.tags) args.push("--tags");
    if (o.setUpstream) args.push("--set-upstream");
    if (o.delete) args.push("--delete");
    if (o.atomic) args.push("--atomic");
    if (o.dryRun) args.push("--dry-run");
    for (const p of list(o.pushOptions)) args.push(`--push-option=${p}`);
    if (o.remote !== undefined || o.refspecs !== undefined) args.push(...plain("a remote", o.remote ?? "origin"), ...plain("a refspec", o.refspecs));
    const stop = { signal: o.signal };
    return this.exchange(() => this.pushed(args, stop), stop);
  }
  private async pushed(args: string[], o: Stoppable): Promise<RefUpdate[]> {
    const r = await this.run(args, { accept: "any", signal: o.signal });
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
    return settled(args, r, out);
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
  async setConfig(key: string, value: string | number | boolean, o: { global?: boolean | undefined } = {}): Promise<void> {
    await this.do(["config", "set", ...(o.global ? ["--global"] : []), "--", key, String(value)]);
  }
  /** Remove a setting. */
  async unsetConfig(key: string, o: { global?: boolean | undefined } = {}): Promise<void> {
    await this.do(["config", "unset", "--all", ...(o.global ? ["--global"] : []), "--", key], { accept: [0, 5] });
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
    return this.with((r) => r.blob(objectAtPath(r, revision, path)));
  }
  /** A file's content in a revision, read as UTF-8. */
  async readTextFile(revision: string, path: string): Promise<string> {
    return decodeUtf8(await this.readFile(revision, path));
  }
  /** Read a directory of regular files from one resolved tree. Keys are relative to the selected directory. */
  async readTreeFiles(revision = "HEAD", o: { path?: string; maxFiles?: number; maxBytes?: number } = {}): Promise<Map<string, Uint8Array>> {
    nonempty("a revision", revision);
    for (const key of ["maxFiles", "maxBytes"] as const) {
      const limit = o[key];
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
        throw new GitError("INVALID_ARGUMENT", `${key} must be a nonnegative safe integer`);
      }
    }
    return this.with((r) => {
      const root = o.path === undefined ? revisions(r).tree(fromText(revision)) : objectAtPath(r, revision, o.path);
      const files = new Map<string, Uint8Array>();
      const blobs = new Map<string, Uint8Array>();
      let remaining = o.maxBytes;
      const visit = (tree: string, prefix: string): void => {
        r.refuseDepth(prefix);
        for (const e of r.tree(tree)) {
          const path = prefix + toText(e.name);
          const mode = canonMode(e.mode);
          if (mode === MODE_TREE) {
            visit(e.oid, path + "/");
            continue;
          }
          if (mode !== MODE_FILE && mode !== MODE_EXEC) {
            throw new GitError("INVALID_ARGUMENT", `expected a regular file at '${path}'`);
          }
          if (files.has(path)) throw new GitError("INVALID_ARGUMENT", `duplicate file name: ${path}`);
          if (o.maxFiles !== undefined && files.size >= o.maxFiles) throw new GitError("INVALID_ARGUMENT", "tree exceeds maxFiles");
          const previous = blobs.get(e.oid);
          if (remaining !== undefined) {
            remaining -= previous?.length ?? r.odb.info(e.oid).size;
            if (remaining < 0) throw new GitError("INVALID_ARGUMENT", "tree exceeds maxBytes");
          }
          // Copy with the original byte type. Buffer.slice() alone would share mutable storage.
          const bytes = previous ? Uint8Array.prototype.slice.call(previous) : r.blob(e.oid);
          if (!previous) blobs.set(e.oid, bytes);
          files.set(path, bytes);
        }
      };
      visit(root, "");
      return files;
    });
  }
  /** Entries of a directory in a revision. Without a path, list the root tree. */
  async listTree(revision = "HEAD", o: { path?: string | undefined; recursive?: boolean | undefined; sizes?: boolean | undefined } = {}): Promise<TreeItem[]> {
    return this.with((r) => {
      const out: TreeItem[] = [];
      const tree = o.path === undefined ? revisions(r).tree(fromText(revision)) : objectAtPath(r, revision, o.path);
      const visit = (oid: string, base: string): void => {
        for (const e of r.tree(oid)) {
          const kind = e.mode & 0o170000;
          const type = kind === 0o040000 ? "tree" : kind === 0o160000 ? "commit" : "blob";
          const path = base + toText(e.name);
          if (type === "tree" && o.recursive) visit(e.oid, path + "/");
          else out.push({ path, mode: e.mode, type, oid: e.oid, size: type === "blob" && o.sizes ? r.odb.info(e.oid).size : null });
        }
      };
      visit(tree, o.path ? o.path.replace(/\/$/, "") + "/" : "");
      return out;
    });
  }
  /** Store content and return its id. */
  async writeBlob(data: string | Uint8Array): Promise<string> {
    return this.with((r) => r.odb.write("blob", typeof data === "string" ? textBytes(data) : data));
  }
  /** Store one directory level; `path` is a plain name here. */
  async writeTree(items: readonly { path: string; mode?: number | undefined; oid: string }[]): Promise<string> {
    return this.with((r) => {
      const names = new Set<string>();
      const entries = items.map(({ path, mode = MODE_FILE, oid }) => {
        const name = fromText(path);
        if (!name || name.includes("/") || name.includes("\0") || name === "." || name === ".." || isHfsDotGit(name) || isNtfsDotGit(name)) {
          throw new GitError("INVALID_ARGUMENT", `invalid tree entry name: ${path}`);
        }
        if (names.has(name)) throw new GitError("INVALID_ARGUMENT", `duplicate tree entry: ${path}`);
        names.add(name);
        if (mode !== MODE_FILE && mode !== MODE_EXEC && mode !== MODE_TREE && mode !== MODE_LINK && mode !== MODE_GITLINK) {
          throw new GitError("INVALID_ARGUMENT", `invalid mode for ${path}: ${mode}`);
        }
        if (mode === MODE_LINK && [DOT_GITMODULES, DOT_GITATTRIBUTES, DOT_GITIGNORE, DOT_MAILMAP].some((file) => isDotName(name, file))) {
          throw new GitError("INVALID_ARGUMENT", `${path} cannot be a symbolic link`);
        }
        oid = oid.toLowerCase();
        if (!isOid(oid, r.algo) || isNullOid(oid)) throw new GitError("INVALID_ARGUMENT", `invalid object id for ${path}: ${oid}`);
        const type = r.odb.spareType(oid);
        // A submodule's commit normally lives in a different repository.
        if (type === null && mode !== MODE_GITLINK) throw new GitError("OBJECT_NOT_FOUND", `object ${oid} for ${path} is unavailable`);
        if (type !== null && type !== modeType(mode)) throw new GitError("OBJECT_TYPE_MISMATCH", `expected ${modeType(mode)} for ${path}, got ${type}`);
        return { name, mode, oid };
      });
      return r.odb.write("tree", encodeTree(entries.sort(compareTreeEntries)));
    });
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
  async addWorktree(path: string, o: { branch?: string | undefined; create?: boolean | undefined; startPoint?: string | undefined; detach?: boolean | undefined } = {}): Promise<Repo> {
    const start = o.startPoint ?? (o.create ? undefined : o.branch);
    await this.do(["worktree", "add", "--quiet", ...(o.detach ? ["--detach"] : []), ...(o.create && o.branch ? ["-b", ...plain("a branch", o.branch)] : []), "--", path, ...list(start)]);
    return Repo.open(this.git, toText(resolve(fromText(this.directory), fromText(path))));
  }
  /** Remove an added work tree; `force` takes changes in it along. */
  async removeWorktree(path: string, o: { force?: boolean | undefined } = {}): Promise<void> {
    await this.do(["worktree", "remove", ...(o.force ? ["--force"] : []), "--", path]);
  }
  /** Submodules with the commit that is recorded for each, and whether it is checked out. */
  async submodules(): Promise<Submodule[]> {
    return this.with((repo) => {
      repo.requireWorkTree();
      return gitlinks(repo, []).map((link) => {
        const { name, state } = inspectGitlink(repo, link);
        const url = repo.config.get(`submodule.${name}.url`);
        return {
          name: toText(name),
          path: toText(repo.relPath(link.path)),
          url: url === null ? null : toText(url),
          recorded: link.unmerged ? repo.algo.nullOid : link.oid,
          state,
        };
      });
    });
  }
  /** Check out the recorded commits; `init` sets up new submodules first. */
  async updateSubmodules(o: Stoppable & { init?: boolean | undefined; recursive?: boolean | undefined; paths?: Paths | undefined } = {}): Promise<void> {
    await this.do(["submodule", "--quiet", "update", ...(o.init ? ["--init"] : []), ...(o.recursive ? ["--recursive"] : []), ...only(o.paths)], { env: PATH_ENV, signal: o.signal });
  }
  /** Files of a revision as a tar or zip archive. `stream(["archive", ...])` is for big ones. */
  async archive(revision = "HEAD", o: { format?: "tar" | "zip" | "tar.gz" | undefined; prefix?: string | undefined; paths?: Paths | undefined } = {}): Promise<Uint8Array> {
    return (await this.run(["archive", `--format=${o.format ?? "tar"}`, ...(o.prefix ? [`--prefix=${o.prefix}`] : []), ...plain("a revision", revision), ...only(o.paths)], { env: PATH_ENV })).stdoutBytes;
  }
  /** Tidy up: pack loose objects and drop what nothing needs. */
  async gc(o: Stoppable & { aggressive?: boolean | undefined; prune?: string | undefined } = {}): Promise<void> {
    await this.do(["gc", "--quiet", ...(o.aggressive ? ["--aggressive"] : []), ...(o.prune ? [`--prune=${o.prune}`] : [])], { signal: o.signal });
  }
  /** Check every object; the list is empty for a healthy repository. */
  async fsck(): Promise<string[]> {
    const r = await this.run(["fsck", "--full", "--no-dangling", "--no-progress"], { accept: "any" });
    return rows(r.stdout + r.stderr);
  }
}

/** What became of the refs, unless one of them could not be changed. */
function settled(args: readonly string[], r: CommandResult, updates: RefUpdate[]): RefUpdate[] {
  if (r.exitCode === 0) return updates;
  throw updates.some((u) => u.status === "rejected") ? new RefsRejectedError(args, r, updates) : new GitCommandError(args, r);
}
