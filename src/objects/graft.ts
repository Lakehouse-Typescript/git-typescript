import type { Repository } from "../repository.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { parseHeaders, parseTag, SIG_KEYS } from "./commit.js";
import type { Oid } from "./hash.js";

/** Write a copy of a commit that has other parents. */
export function graftCommit(repo: Repository, oid: Oid, name: BStr, parents: readonly Oid[]): Oid {
  const text = bin(repo.odb.read(oid, "commit").data);
  const { headers, body } = parseHeaders(text);
  let signed = false;
  const lines: BStr[] = [];
  for (const { key, value } of headers) {
    if (key === "mergetag") {
      const tag = repo.odb.hash("tag", unbin(value + "\n"));
      if (!parents.includes(parseTag(unbin(value + "\n"), tag).object)) {
        throw new GitError("INVALID_ARGUMENT", `original commit '${name}' contains mergetag '${tag}' that is discarded; use --edit instead of --graft`);
      }
    }
    if (SIG_KEYS.has(key)) signed = true;
    else if (key !== "parent") lines.push(`${key} ${value.replaceAll("\n", "\n ")}\n`);
    if (key === "tree") lines.push(...parents.map((p) => `parent ${p}\n`));
  }
  if (signed) {
    repo.ctx.warning(`the original commit '${name}' has a gpg signature`);
    repo.ctx.warning("the signature will be removed in the replacement commit!");
  }
  return repo.odb.write("commit", unbin(`${lines.join("")}\n${text.slice(body)}`));
}
