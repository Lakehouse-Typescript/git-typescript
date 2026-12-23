import { parseNameList } from "../objects/name-list.js";
import type { Oid } from "../objects/hash.js";
import { isLnk, isReg } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readText } from "../util/fsutil.js";

const DEFAULT_FILE = ".git-blame-ignore-revs";
const TOO_LARGE = 100 * 1024 * 1024;

/** The commits that blame looks through. `files`: in the order given, "" forgets those before. */
export function ignoredCommits(repo: Repository, files: readonly BStr[], names: readonly BStr[]): Set<Oid> {
  let found: Oid[] = [];
  const { ctx, algo } = repo;
  const usual = files.includes("") ? null : usualList(repo);
  if (usual !== null) found = parseNameList(usual, algo);
  for (const file of files.slice(files.lastIndexOf("") + 1)) {
    const text = readList(repo, repo.workTree === null ? ctx.abs(file) : repo.abs(file));
    if (text === null) throw fatal(`could not open object name list: ${file}`);
    found.push(...parseNameList(text, algo));
  }
  const out = new Set<Oid>();
  // What is not here is not worth a fetch.
  const { promisorFetch } = repo;
  repo.promisorFetch = () => false;
  for (const oid of found) {
    const commit = repo.peelTo(oid, "commit");
    if (commit !== null) out.add(commit);
  }
  repo.promisorFetch = promisorFetch;
  for (const name of names) {
    const commit = revisions(repo).tryCommit(name);
    if (commit === null) throw fatal(`cannot find revision ${name} to ignore`);
    out.add(commit);
  }
  return out;
}

function readList(repo: Repository, path: BStr): BStr | null {
  try {
    return readText(repo.ctx.fs, path);
  } catch {
    return null;
  }
}

/** The list that a project keeps in its top directory. */
function usualList(repo: Repository): BStr | null {
  const { ctx } = repo;
  if (repo.workTree !== null) {
    const path = repo.abs(DEFAULT_FILE);
    const st = ctx.fs.lstat(path);
    if (!st || isLnk(st.mode) || !isReg(st.mode)) return null;
    if (st.size > TOO_LARGE) {
      ctx.warning(`ignoring overly large ignore-revs file '${DEFAULT_FILE}'`);
      return null;
    }
    return readList(repo, path);
  }
  const head = repo.head();
  const e = head === null ? null : repo.treeEntry(head, DEFAULT_FILE);
  if (!e || !isReg(e.mode)) return null;
  if ((repo.odb.tryInfo(e.oid)?.size ?? 0) > TOO_LARGE) {
    ctx.warning(`ignoring overly large ignore-revs blob 'HEAD:${DEFAULT_FILE}'`);
    return null;
  }
  return bin(repo.blob(e.oid));
}
