import type { HashAlgo, Oid } from "../objects/hash.js";
import { trimEndBytes, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { Verifier } from "./verify.js";

export type RawRef = { oid: Oid; symref?: undefined } | { symref: BStr; oid?: undefined };

/** Why one update of many was refused, in the words shown to users. */
export type RejectReason =
  | "refname conflict"
  | "reference already exists"
  | "reference does not exist"
  | "incorrect old value provided"
  | "invalid new value provided"
  | "expected symref but found regular ref";

export class RefRejected extends GitError {
  constructor(
    readonly reason: RejectReason,
    message: string,
  ) {
    super(reason === "reference does not exist" ? "REF_NOT_FOUND" : reason === "invalid new value provided" ? "REF_INVALID" : "REF_CONFLICT", message);
  }
}

/** The storage as a whole cannot be used, whatever the ref. */
export class StorageError extends GitError {}

export interface RefRecord {
  name: BStr;
  oid: Oid | null;
  symref?: BStr;
  /** Object behind an annotated tag, when storage already knows it. */
  peeled?: Oid | null;
  /** The stored value cannot be understood. */
  broken?: boolean;
}

export interface ReflogEntry {
  old: Oid;
  new: Oid;
  /** "Name <email>" */
  who: BStr;
  time: number;
  tz: number;
  message: BStr;
  /** Number of the entry where storage counts them; keeps its place when a log is rewritten. */
  at?: number;
}

/** Collapse whitespace so that a message fits on one reflog line. */
export function cleanReflogMessage(msg: BStr): BStr {
  return trimEndBytes(msg.replace(/[ \t\n\v\f\r]+/g, " "));
}

/** One change to one stored ref, with symbolic refs already followed and the expected value checked. */
export interface RefChange {
  name: BStr;
  /** null deletes; undefined leaves the value alone (verify or log only). */
  value?: RawRef | null;
  /** Reflog entry to add. With `value` null it only matters where the log outlives the ref. */
  log?: ReflogEntry;
  /** Create the reflog even where the configuration would not. */
  forceLog?: boolean;
  /** The ref goes, its log stays. */
  keepLog?: boolean;
}

/** Runs the reference-transaction hook with lines of "<old> <new> <ref>"; false means that it refuses. */
export type RefHook = (state: "preparing" | "prepared" | "committed" | "aborted", lines: () => BStr) => boolean;

/** Ask the hook, and give up when it refuses. */
export function askHook(hook: RefHook | undefined, state: "preparing" | "prepared", lines: () => BStr, undo: () => void = () => void hook?.("aborted", lines)): void {
  if (hook?.(state, lines) !== false) return;
  undo();
  throw new GitError("HOOK_REJECTED", `in '${state}' phase, update aborted by the reference-transaction hook`);
}

export interface SessionOptions {
  /** Nobody else sees the repository yet and there are no refs: write many quickly. */
  initial?: boolean;
  /** The values of refs do not matter: they are not read. */
  logOnly?: boolean;
  /** What stops a new ref of this name from existing, or null. */
  blocker: (name: BStr) => BStr | null;
}

/** Refs locked together for one transaction. */
export interface RefSession {
  /**
   * Lock one ref and read what is stored; null when there is nothing. `needed`: the caller fails without a value.
   * Throws RefRejected when other refs are in the way.
   */
  lock(name: BStr, needed: boolean): RawRef | null;
  /** Let go of a ref that will not be changed after all. */
  unlock?(name: BStr): void;
  /** Take what else writing needs, now that every change is known. */
  prepare(changes: readonly RefChange[]): void;
  commit(): void;
  abort(): void;
}

/** Gets the entries, oldest first, and says what stays (null removes the log) and where the ref moves; undefined changes nothing. `asIs` keeps empty messages the way new entries have them. */
export type ReflogEdit = (entries: ReflogEntry[]) => { entries: ReflogEntry[] | null; value?: Oid; asIs?: boolean } | undefined;

export interface PackRefsOptions {
  all?: boolean;
  prune?: boolean;
  auto?: boolean;
  include?: BStr[];
  exclude?: BStr[];
}

/** Storage of refs and reflogs. Names are complete and already checked. */
export interface RefBackend {
  readonly format: "files" | "reftable";
  read(name: BStr): RawRef | null;
  /** Refs whose name starts with `prefix`, in byte order. `prefix` "" covers refs/ only. */
  list(prefix: BStr): RefRecord[];
  /** HEAD and other refs outside refs/, in byte order. */
  listRoot(): RefRecord[];
  begin(o: SessionOptions): RefSession;
  hasReflog(name: BStr): boolean;
  /** Why a ref cannot be renamed or copied, or null. */
  pinned?(name: BStr): string | null;
  readReflog(name: BStr): ReflogEntry[];
  /** Change a log while nobody else can touch the ref. */
  editReflog(name: BStr, edit: ReflogEdit): void;
  listReflogs(): BStr[];
  pack(opts: PackRefsOptions): void;
  needsPacking(opts: PackRefsOptions): boolean;
  /** Rename or copy a ref with its log and add `entry` to that, in one step. Done through sessions when missing. */
  move?(from: BStr, to: BStr, oid: Oid, entry: ReflogEntry, copy: boolean): void;
  /** Create empty storage. */
  init(): void;
  /** Put refs and logs into empty storage. */
  fill(refs: readonly RefRecord[], logs: Iterable<readonly [BStr, ReflogEntry[]]>): void;
  /** Delete the storage with everything in it. */
  destroy(): void;
  /** Look for damage; `worktree` is the id of a linked one. Storage as plain files is checked without this. */
  verify?(worktree: BStr | null, v: Verifier): void;
}

/** What a file that holds one ref says. */
export function parseRef(name: BStr, text: BStr, algo: HashAlgo): RawRef {
  if (text.startsWith("ref:")) return { symref: text.slice(4).replace(/^[ \t\n\r]+/, "").replace(/[ \t\n\r]+$/, "") };
  const { hexsz } = algo;
  if (/^[0-9a-f]+$/i.test(text.slice(0, hexsz)) && text.length >= hexsz && (text.length === hexsz || /[ \t\n\r]/.test(text[hexsz]!))) {
    return { oid: text.slice(0, hexsz).toLowerCase() };
  }
  throw new GitError("REF_INVALID", `reference broken: ${name}`);
}
