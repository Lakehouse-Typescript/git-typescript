import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, unbin, type BStr } from "../util/bytes.js";

/** What becomes of the note an object has already when another one comes, or none at all; null leaves it without any. */
export type Combine = (repo: Repository, old: Oid, now: Oid | null) => Oid | null;

export type CombineMode = "overwrite" | "concatenate" | "cat_sort_uniq" | "ignore";

function text(repo: Repository, note: Oid | null): BStr {
  const o = note === null ? null : repo.odb.tryRead(note);
  return o?.type === "blob" ? bin(o.data) : "";
}

const store = (repo: Repository, t: BStr): Oid => repo.odb.write("blob", unbin(t));

const lines = (t: BStr): BStr[] => t.split("\n").filter((l) => l !== "");

export const COMBINE: Record<CombineMode, Combine> = {
  overwrite: (_repo, _old, now) => now,
  ignore: (_repo, old) => old,
  concatenate(repo, old, now) {
    const more = text(repo, now);
    if (more === "") return old;
    const first = text(repo, old);
    if (first === "") return now;
    return store(repo, `${first.replace(/\n$/, "")}\n\n${more}`);
  },
  cat_sort_uniq(repo, old, now) {
    const all = new Set([...lines(text(repo, old)), ...lines(text(repo, now))]);
    return store(repo, [...all].sort().map((l) => l + "\n").join(""));
  },
};
