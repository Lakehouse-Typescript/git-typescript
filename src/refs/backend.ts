import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";

export type RawRef = { oid: Oid; symref?: undefined } | { symref: BStr; oid?: undefined };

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
}

/** Why a ref could not be changed, in the words used for reports. */
export type RefRejection =
  | "refname conflict"
  | "reference already exists"
  | "reference does not exist"
  | "incorrect old value provided"
  | "invalid new value provided"
  | "expected symref but found regular ref";

export class RefError extends GitError {
  constructor(
    message: BStr,
    readonly reason: RefRejection,
  ) {
    super("REF_CONFLICT", message);
  }
}

/** One change to one stored ref, with symbolic refs already followed. */
export interface RefChange {
  name: BStr;
  /** Name to use in messages, when the change reached this ref through another. */
  via?: BStr;
  /** null deletes; undefined leaves the value alone (verify or log only). */
  value?: RawRef | null;
  /** Required current value: null for "must not exist". */
  expect?: RawRef | null;
  /** Reflog entry to add. */
  log?: ReflogEntry;
  /** Create the reflog even where the configuration would not. */
  forceLog?: boolean;
  /** Only the log changes, as for HEAD when its branch moves. */
  logOnly?: boolean;
  /** The change this log entry belongs to. */
  of?: RefChange;
  /** Remove just the entry in the main storage, keeping the reflog. */
  keepLog?: boolean;
}

export interface PrepareOptions {
  initial?: boolean;
  /** Leave out changes that cannot be made and tell why, instead of giving up. */
  reject?: (change: RefChange, why: RefError) => void;
}

export interface Prepared {
  commit(): void;
  abort(): void;
}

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
  /** Lock everything and check expectations; throws REF_CONFLICT or LOCKED. */
  prepare(changes: RefChange[], opts?: PrepareOptions): Prepared;
  hasReflog(name: BStr): boolean;
  readReflog(name: BStr): ReflogEntry[];
  /** Replace the whole log (used by expiry). null removes it. */
  writeReflog(name: BStr, entries: ReflogEntry[] | null): void;
  listReflogs(): BStr[];
  pack(opts: PackRefsOptions): void;
  /** Create empty storage. */
  init(): void;
}
