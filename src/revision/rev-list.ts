import type { DiffOptions } from "../diff/options.js";
import type { Oid } from "../objects/hash.js";
import type { CommitNode, Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

/** A commit as a history command sees it. */
export interface WalkedCommit extends CommitNode {
  /** Parents after history simplification. */
  readonly shown: readonly Oid[];
  /** ">" or "<" for --left-right, "=" or "+" for --cherry-mark, "-" for boundary commits, "^" for hidden ones. */
  readonly mark: "" | "<" | ">" | "=" | "+" | "-" | "^";
  readonly boundary: boolean;
}

export interface RevisionOptions {
  /** Revision to use when the arguments name none, usually "HEAD". */
  fallback?: BStr;
  /** Also accept diff options, storing them here. */
  diff?: DiffOptions;
  /** Called for arguments nobody understands; return how many were used, or 0 to refuse. */
  unknown?: (args: readonly BStr[], i: number) => number;
}

/** Everything `git log` and friends learn from revisions, limits and paths on the command line. */
export abstract class RevisionQuery {
  /** Commits (and other objects) named directly, in order. */
  abstract readonly include: readonly { oid: Oid; name: BStr }[];
  abstract readonly exclude: readonly { oid: Oid; name: BStr }[];
  abstract walk(): Generator<WalkedCommit>;
  static parse(_repo: Repository, _args: readonly BStr[], _o: RevisionOptions = {}): RevisionQuery {
    return pending("revision walking");
  }
}
