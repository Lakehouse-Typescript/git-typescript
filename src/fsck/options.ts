export interface CheckOptions {
  /** Also look through packs and alternates. */
  full: boolean;
  /** Only look whether everything needed is there. */
  connectivityOnly: boolean;
  strict: boolean;
  verbose: boolean;
  unreachable: boolean;
  dangling: boolean;
  root: boolean;
  tags: boolean;
  /** Start from the index even when objects are given. */
  cache: boolean;
  reflogs: boolean;
  lostFound: boolean;
  names: boolean;
  references: boolean;
  progress: boolean;
}

/** Bits of the exit code. */
export const BAD_OBJECT = 1;
export const BAD_LINK = 2;
export const BAD_REF = 8;
