import type { Context } from "../context.js";
import { isNullOid, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { S_IFGITLINK, S_IFMT } from "../platform/types.js";
import { unbin } from "../util/bytes.js";
import { contentOf } from "./compare.js";
import type { DiffContext } from "./diffcore.js";
import type { DiffSide } from "./types.js";

/** Bytes of one side. `keep` remembers them for later steps. */
export function sideBytes(s: DiffSide, repo: Repository | null, cx: DiffContext, keep = true): Uint8Array {
  if (s.data) return s.data;
  const d = contentOf(repo, s, cx.wt);
  if (!keep) s.data = undefined;
  return d;
}

export function hashBlob(data: Uint8Array, repo: Repository | null, ctx?: Context): Oid {
  if (repo) return repo.odb.hash("blob", data);
  return ctx ? ctx.platform.hash("sha1", unbin(`blob ${data.length}\0`), data) : "";
}

/** Object id of one side, hashing files of the work tree. */
export function sideId(s: DiffSide, repo: Repository | null, cx: DiffContext): Oid {
  if (s.mode === 0 || (!isNullOid(s.oid) && !s.worktree)) return s.oid;
  if ((s.mode & S_IFMT) === S_IFGITLINK) return cx.wt?.gitlinkHead(s.path) ?? s.oid;
  return (s.hashed ??= hashBlob(sideBytes(s, repo, cx), repo, cx.ctx));
}
