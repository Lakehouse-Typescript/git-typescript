import type { BStr } from "../util/bytes.js";

/** One run of changes with the lines around it. */
export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** The hunk as it stands in the input, header and all. */
  source: BStr;
  /** Each with its first character; the last one of a file may lack its newline. */
  lines: BStr[];
  /** Unchanged lines at both ends. */
  lead: number;
  trail: number;
  /** Line of the input where the hunk header is. */
  at: number;
  rejected: boolean;
}

/** One direction of a binary patch. */
export interface BinaryChange {
  kind: "literal" | "delta";
  data: Uint8Array;
}

/** What a patch says about one file. */
export interface FilePatch {
  oldName: BStr | null;
  newName: BStr | null;
  /** 0 when the patch does not tell. */
  oldMode: number;
  newMode: number;
  /** null: only the files themselves can tell. */
  isNew: boolean | null;
  isDelete: boolean | null;
  isRename: boolean;
  isCopy: boolean;
  /** Similarity in percent. */
  score: number;
  /** Ids from the index line, often abbreviated; "" when there is none. */
  oldOid: BStr;
  newOid: BStr;
  /** Names are from the top of the repository instead of the current directory. */
  fromTop: boolean;
  isBinary: boolean;
  /** Contents of a binary patch: this way and back. */
  binary: { forward: BinaryChange; back: BinaryChange | null } | null;
  hunks: PatchHunk[];
  added: number;
  deleted: number;
  /** Old lines end in CR LF. */
  crlf: boolean;
}

export type WhitespaceAction = "nowarn" | "warn" | "error" | "fix";

export function shownName(p: FilePatch): BStr {
  return p.oldName !== null && p.newName !== null && p.oldName !== p.newName ? `${p.oldName} => ${p.newName}` : (p.newName ?? p.oldName!);
}
