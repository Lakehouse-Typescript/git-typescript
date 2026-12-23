import type { Refspec } from "../transport/refspec.js";
import type { BStr } from "../util/bytes.js";

/** What to do with signatures that the stream may make invalid. */
export type SignatureMode = "abort" | "verbatim" | "warn-verbatim" | "warn-strip" | "strip";
/** What to do with tags whose object is not part of the stream. */
export type FilteredMode = "abort" | "drop" | "rewrite";
export type ReencodeMode = "abort" | "yes" | "no";

export const SIGNATURE_MODES: ReadonlyMap<BStr, SignatureMode> = new Map([
  ["abort", "abort"], ["verbatim", "verbatim"], ["ignore", "verbatim"], ["warn-verbatim", "warn-verbatim"], ["warn", "warn-verbatim"], ["warn-strip", "warn-strip"], ["strip", "strip"],
]);
export const FILTERED_MODES: ReadonlyMap<BStr, FilteredMode> = new Map([["abort", "abort"], ["drop", "drop"], ["rewrite", "rewrite"]]);
export const REENCODE_MODES: ReadonlyMap<BStr, ReencodeMode> = new Map([["abort", "abort"], ["yes", "yes"], ["true", "yes"], ["on", "yes"], ["no", "no"], ["false", "no"], ["off", "no"]]);

export interface ExportSettings {
  progress: number;
  signedTags: SignatureMode;
  signedCommits: SignatureMode;
  filteredTags: FilteredMode;
  reencode: ReencodeMode;
  fakeTagger: boolean;
  fullTree: boolean;
  done: boolean;
  data: boolean;
  refspecs: Refspec[];
  /** Null when names are to stay. */
  anonymize: ReadonlyMap<BStr, BStr> | null;
  /** Name parents outside of the stream by their object names. */
  excludedParents: boolean;
  originalIds: boolean;
  markTags: boolean;
}
