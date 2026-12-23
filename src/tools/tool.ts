import type { BStr } from "../util/bytes.js";

export type ToolMode = "merge" | "diff";

/** The files a tool works with. To compare, `local` and `remote` are enough; the others name the path. */
export interface ToolFiles {
  base: BStr;
  local: BStr;
  remote: BStr;
  merged: BStr;
  /** Whether the two sides have a common ancestor. The file `base` is there but empty without one. */
  hasBase: boolean;
  /** The merged file as it was before. */
  backup?: BStr;
}

/** What a tool can ask for while it is started. */
export interface Launch {
  /** The program as configured or found. */
  program: BStr;
  /** Run the program and wait for it. */
  exec: (args: readonly BStr[]) => Promise<number>;
  /** Run it without a user to see what it prints. */
  output: (args: readonly BStr[]) => BStr;
  setting: (key: string) => BStr | null;
  flag: (key: string) => boolean | null;
  complain: (message: BStr) => void;
  copy: (from: BStr, to: BStr) => void;
  /** Make `base` hold what both sides have in common. */
  shareBase: () => void;
  /** The top of the work tree. */
  top: BStr;
}

export interface BuiltinTool {
  /** Names of its program, the preferred one first. The last is shown when there is none. */
  programs: readonly BStr[];
  /** The same when it compares, if that is another program. */
  diffPrograms?: readonly BStr[];
  about: string;
  /** More about it as a merge tool. */
  aboutMerge?: string;
  /** Needs no graphical session. */
  terminal?: boolean;
  /** Its exit status tells whether the merge is done. For others it counts whether they wrote the file. */
  trusted?: boolean;
  /** Cannot read /dev/null, which stands for a file that is not there. */
  needsFiles?: boolean;
  /** What it prints is of no use, in every mode or in this one. */
  silent?: true | ToolMode;
  /** Arguments to compare two files. Without it, the tool can only merge. */
  diff?: (f: ToolFiles) => readonly BStr[];
  /** Arguments to merge, or whatever has to happen instead; null after a complaint. */
  merge?: (f: ToolFiles, launch: Launch) => readonly BStr[] | Promise<number> | number;
}
