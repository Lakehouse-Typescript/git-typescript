import { fileFromTop } from "../cli/filename.js";
import { DriverSet } from "../diff/driver.js";
import type { DiffOptions } from "../diff/options.js";
import { convertedText } from "../diff/textconv.js";
import type { DiffSide } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import { MODE_LINK } from "../objects/tree.js";
import { isLnk, isReg } from "../platform/types.js";
import type { CommitNode, Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { RevisionItem } from "../revision/ranges.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readText } from "../util/fsutil.js";
import { isCrlfText } from "../worktree/convert.js";
import { WorkTree } from "../worktree/worktree.js";
import { isBlob, type Draft } from "./history.js";

const NO_ENTRY = "No such file or directory";

/** An argument that is not one of the options of blame itself. */
export interface Word {
  text: BStr;
  /** A name, not an option about revisions or its value. */
  name: boolean;
}

/** Tell the file from what selects revisions. `after`: the arguments behind "--". Null when no file is named. */
export function splitWords(repo: Repository, words: readonly Word[], after: readonly BStr[] | null): { path: BStr; revs: BStr[] } | null {
  const names = words.filter((w) => w.name);
  if (after) {
    const [path, rev] = after;
    if (path === undefined || after.length > (names.length ? 1 : 2)) return null;
    return { path, revs: [...words.map((w) => w.text), ...(rev === undefined ? [] : [rev])] };
  }
  const last = names[names.length - 1];
  if (!last) return null;
  if (names.length === 1 && repo.bare && revisions(repo).find(last.text, { quiet: true }) !== null) throw fatal("missing <path> to blame");
  // The old order: file first, then the revision.
  const { ctx } = repo;
  const swapped = names.length === 2 && !ctx.fs.lstat(ctx.abs(last.text)) && revisions(repo).find(last.text, { quiet: true }) !== null;
  const file = swapped ? names[0]! : last;
  return { path: file.text, revs: words.filter((w) => w !== file).map((w) => w.text) };
}

/** The commit whose file is looked at, or null for the one that is not committed yet. */
export function soleCommit(repo: Repository, items: readonly RevisionItem[], reverse: boolean): { oid: Oid; name: BStr } | null {
  let found: { oid: Oid; name: BStr } | null = null;
  for (const it of items) {
    const oid = repo.peelTo(it.oid, "commit");
    if (oid === null) throw fatal(`Non commit ${it.name}?`);
    if (found) throw fatal(reverse ? `More than one commit to dig up from, ${it.name} and ${found.name}?` : `More than one commit to dig from ${it.name} and ${found.name}?`);
    found = { oid, name: it.name };
  }
  return found;
}

/** What the next commit would be given a file from the work tree or from elsewhere (`contents`). */
export function draftOf(repo: Repository, path: BStr, contents: BStr | null, onto: Oid | null, diff: DiffOptions): Draft {
  const { ctx } = repo;
  const wt = repo.workTree === null ? null : new WorkTree(repo);
  const parents = onto === null ? heads(repo) : [onto];
  // The real time, whatever tests say it is.
  const now = Math.floor(ctx.platform.now() / 1000);
  const node: CommitNode = { oid: "0".repeat(repo.algo.hexsz), tree: repo.algo.emptyTree, parents, date: now, generation: 0, order: 0 };
  if (onto === null && !parents.some((p) => isBlob(repo.treeEntry(p, path)?.mode ?? 0)) && !(wt && repo.readIndex().has(path))) throw fatal(`no such path '${path}' in HEAD`);
  const date = { time: now, tz: Math.round(ctx.clock.offset(now)) };
  const indexHasCrlf = (): boolean => {
    const e = repo.readIndex().get(path);
    const known = e && isReg(e.mode) ? repo.odb.tryRead(e.oid) : null;
    return known !== null && isCrlfText(known.data);
  };
  const clean = (data: Uint8Array): BStr => bin(wt ? wt.converter().toGit(path, data, { indexHasCrlf }) : data);
  if (contents !== null) {
    const { text, mode, source } = external(repo, contents);
    return { node, path, mode, text: clean(unbin(text)), who: { name: "External file (--contents)", email: "external.file", date }, summary: `Version of ${path} from ${source}` };
  }
  const st = wt!.lstat(path);
  if (!st) throw fatal(`Cannot lstat '${path}': ${NO_ENTRY}`);
  if (!isLnk(st.mode) && !isReg(st.mode)) throw fatal(`unsupported file type ${path}`);
  const mode = isLnk(st.mode) ? MODE_LINK : wt!.modeFor(st);
  const side: DiffSide = { path, mode, oid: "", dirty: 0, worktree: true };
  const driver = diff.textconv ? DriverSet.of(repo, { wt }).converter(side) : null;
  const text = driver ? convertedText(side, driver, diff, { wt }) : isLnk(st.mode) ? ctx.fs.readlink(repo.abs(path)) : clean(wt!.readRaw(path, st));
  return { node, path, mode, text, who: { name: "Not Committed Yet", email: "not.committed.yet", date }, summary: `Version of ${path} from ${path}` };
}

function external(repo: Repository, name: BStr): { text: BStr; mode: number; source: BStr } {
  const { ctx } = repo;
  if (name === "-") return { text: bin(ctx.stdin.readAll()), mode: 0, source: "standard input" };
  const path = fileFromTop(repo, name);
  const st = ctx.fs.stat(path);
  if (!st) throw fatal(`Cannot stat '${name}': ${NO_ENTRY}`);
  return { text: readText(ctx.fs, path) ?? "", mode: st.mode, source: name };
}

/** HEAD and what is being merged into it. */
function heads(repo: Repository): Oid[] {
  const head = repo.head();
  if (head === null) throw fatal("no such ref: HEAD");
  const merged = (readText(repo.ctx.fs, repo.gitPath("MERGE_HEAD")) ?? "").split("\n").filter((l) => l !== "");
  return [head, ...merged];
}
