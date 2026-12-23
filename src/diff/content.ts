import type { Context } from "../context.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { S_IFGITLINK, S_IFMT } from "../platform/types.js";
import { bytesEqual, unbin } from "../util/bytes.js";
import { contentOf } from "./compare.js";
import type { DiffContext } from "./diffcore.js";
import type { DiffPair, DiffSide } from "./types.js";

/** In a partial clone, fetch what is missing of the pairs that differ in one go. */
export function fetchContents(pairs: readonly DiffPair[], repo: Repository | null): void {
  if (!repo?.partial) return;
  const wanted: Oid[] = [];
  for (const { one, two } of pairs) {
    if (one.oid === two.oid && one.mode && two.mode) continue;
    for (const s of [one, two]) if (s.mode && (s.mode & S_IFMT) !== S_IFGITLINK && !s.worktree && !s.data && !isNullOid(s.oid)) wanted.push(s.oid);
  }
  repo.prefetch(wanted);
}

/** Bytes of one side. `keep` remembers them for later steps. */
export function sideBytes(s: DiffSide, repo: Repository | null, cx: DiffContext, keep = true): Uint8Array {
  if (s.data) return s.data;
  const d = contentOf(repo, s, cx.wt);
  if (!keep) s.data = undefined;
  return d;
}

/** Size of one side, from its object when nobody needs the content. */
export function sideSize(s: DiffSide, repo: Repository | null, cx: DiffContext): number {
  const known = s.data || s.worktree || s.read || s.mode === 0 || (s.mode & S_IFMT) === S_IFGITLINK ? undefined : repo?.odb.tryInfo(s.oid)?.size;
  return known ?? sideBytes(s, repo, cx).length;
}

export function hashBlob(data: Uint8Array, repo: Repository | null, ctx?: Context): Oid {
  if (repo) return repo.odb.hash("blob", data);
  return ctx ? ctx.platform.hash("sha1", unbin(`blob ${data.length}\0`), data) : "";
}

/** Whether both sides hold the same; what came through a pipe has no id that would tell. */
export function sameContent(a: DiffSide, b: DiffSide, repo: Repository | null, cx: DiffContext): boolean {
  const id = sideId(a, repo, cx);
  if (id !== sideId(b, repo, cx)) return false;
  return !isNullOid(id) || !a.data || !b.data || bytesEqual(a.data, b.data);
}

/** Object id of one side, hashing files of the work tree. */
export function sideId(s: DiffSide, repo: Repository | null, cx: DiffContext): Oid {
  if (s.mode === 0 || (!isNullOid(s.oid) && !s.worktree)) return s.oid;
  if ((s.mode & S_IFMT) === S_IFGITLINK) return cx.wt?.gitlinkHead(s.path) ?? s.oid;
  return (s.hashed ??= hashBlob(sideBytes(s, repo, cx), repo, cx.ctx));
}
