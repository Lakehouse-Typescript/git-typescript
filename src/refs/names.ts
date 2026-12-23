import type { BStr } from "../util/bytes.js";

/** Rules of git-check-ref-format for one full name. */
export function isValidRefName(name: BStr, opts: { onelevel?: boolean; pattern?: boolean } = {}): boolean {
  if (name === "@" || name === "") return false;
  let stars = 0;
  let parts = 0;
  let start = 0;
  for (let i = 0; i <= name.length; i++) {
    const c = i < name.length ? name.charCodeAt(i) : 47;
    if (c === 47) {
      if (i === start) return false;
      if (name.charCodeAt(start) === 46) return false;
      if (i - start >= 5 && name.startsWith(".lock", i - 5)) return false;
      parts++;
      start = i + 1;
      continue;
    }
    if (c < 33 || c === 127) return false;
    switch (c) {
      case 46: // .
        if (name.charCodeAt(i + 1) === 46) return false;
        break;
      case 64: // @
        if (name.charCodeAt(i + 1) === 123) return false;
        break;
      case 42: // *
        if (!opts.pattern || ++stars > 1) return false;
        break;
      case 58: case 63: case 91: case 92: case 94: case 126: // : ? [ \ ^ ~
        return false;
    }
  }
  if (name.charCodeAt(name.length - 1) === 46) return false;
  return parts > 1 || !!opts.onelevel;
}

/** HEAD, FETCH_HEAD, ORIG_HEAD and friends: capitals directly in the git directory. */
export function isRootRef(name: BStr): boolean {
  return name === "HEAD" || (name.endsWith("_HEAD") && /^[A-Z_-]+$/.test(name)) || IRREGULAR.has(name);
}
const IRREGULAR = new Set(["AUTO_MERGE", "BISECT_EXPECTED_REV", "NOTES_MERGE_PARTIAL", "NOTES_MERGE_REF", "MERGE_AUTOSTASH"]);

/** Files that look like refs but hold more than one value. */
export const isPseudoRef = (name: BStr): boolean => name === "FETCH_HEAD" || name === "MERGE_HEAD";

export function isPseudoSyntax(name: BStr): boolean {
  return /^[A-Z_]+$/.test(name);
}

/** Names that every worktree has for itself. */
export function isPerWorktree(name: BStr): boolean {
  return name.startsWith("refs/worktree/") || name.startsWith("refs/bisect/") || name.startsWith("refs/rewritten/") || !name.startsWith("refs/");
}

export type RefHome = { kind: "current" | "shared" | "main" | "other"; worktree?: BStr; name: BStr };

/** Split "main-worktree/X" and "worktrees/<id>/X". */
export function locateRef(name: BStr): RefHome {
  if (name.startsWith("main-worktree/")) {
    const rest = name.slice(14);
    return isPerWorktree(rest) ? { kind: "main", name: rest } : { kind: "shared", name: rest };
  }
  if (name.startsWith("worktrees/")) {
    const s = name.indexOf("/", 10);
    if (s > 0) {
      const rest = name.slice(s + 1);
      return isPerWorktree(rest) ? { kind: "other", worktree: name.slice(10, s), name: rest } : { kind: "shared", name: rest };
    }
  }
  return isPerWorktree(name) ? { kind: "current", name } : { kind: "shared", name };
}

/** A name we may touch on disk even if its format is bad: no ".." or empty parts that could escape. */
export function isSafeRefName(name: BStr): boolean {
  if (name.startsWith("refs/")) {
    const rest = name.slice(5);
    if (rest === "" || rest.startsWith("/")) return false;
    return !rest.split("/").some((p) => p === ".." || p === "." || p === "");
  }
  return isPseudoSyntax(name);
}

export const LOOKUP_RULES: readonly ((n: BStr) => BStr)[] = [
  (n) => n,
  (n) => `refs/${n}`,
  (n) => `refs/tags/${n}`,
  (n) => `refs/heads/${n}`,
  (n) => `refs/remotes/${n}`,
  (n) => `refs/remotes/${n}/HEAD`,
];

export function shortBranch(ref: BStr): BStr {
  return ref.startsWith("refs/heads/") ? ref.slice(11) : ref;
}
