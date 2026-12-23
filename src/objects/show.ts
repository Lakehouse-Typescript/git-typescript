import type { Mailmap } from "../mailmap.js";
import type { Repository } from "../repository.js";
import { bin, unbin } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { quotePath } from "../util/quote.js";
import type { ObjectType, Oid } from "./hash.js";
import { canonMode, modeStr, modeType, parseTree } from "./tree.js";

/** The contents of an object, with the people in it replaced when there is a mailmap. */
export function readForShow(repo: Repository, oid: Oid, type: ObjectType, people: Mailmap | null, replace = true): Uint8Array {
  let o;
  try {
    o = repo.odb.tryRead(oid, replace, type === "blob");
  } catch (e) {
    if (!(e instanceof GitError) || e.code !== "OBJECT_CORRUPT" || type !== "blob") throw e;
    if (typeof e.cause === "string") repo.ctx.error(e.cause);
    throw fatal(`unable to stream ${oid} to stdout`, "OBJECT_CORRUPT");
  }
  if (!o) throw fatal(`object ${oid} disappeared`, "OBJECT_NOT_FOUND");
  return people && (o.type === "commit" || o.type === "tag") ? unbin(people.mapHeader(bin(o.data))) : o.data;
}

/** The same, but a tree is turned into a list that can be read. */
export function prettyObject(repo: Repository, oid: Oid, type: ObjectType, people: Mailmap | null): Uint8Array {
  if (type !== "tree") return readForShow(repo, oid, type, people);
  const quoteHigh = repo.config.bool("core.quotepath", true);
  const lines = parseTree(repo.odb.read(oid).data, repo.algo).map((e) => {
    const mode = canonMode(e.mode);
    return `${modeStr(mode)} ${modeType(mode)} ${e.oid}\t${quotePath(e.name, quoteHigh)}\n`;
  });
  return unbin(lines.join(""));
}
