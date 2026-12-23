import type { Oid } from "../objects/hash.js";
import type { Stat } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";

/** One line of the index. Stat fields are zero when the file was not looked at. */
export interface IndexEntry {
  path: BStr;
  mode: number;
  oid: Oid;
  /** 0 normally; 1 base, 2 ours, 3 theirs while a path is unmerged. */
  stage: number;
  ctimeSec: number;
  ctimeNsec: number;
  mtimeSec: number;
  mtimeNsec: number;
  dev: number;
  ino: number;
  uid: number;
  gid: number;
  /** Low 32 bits of the file size. */
  size: number;
  assumeValid: boolean;
  skipWorktree: boolean;
  intentToAdd: boolean;
  fsmonitorValid?: boolean;
  /** Known to match the work tree in this process. */
  upToDate?: boolean;
  /** Place in the shared file of a split index. */
  shared?: number;
}

/** What tells whether a file may have changed. */
export type StatData = Pick<IndexEntry, "ctimeSec" | "ctimeNsec" | "mtimeSec" | "mtimeNsec" | "dev" | "ino" | "uid" | "gid" | "size">;

export function makeEntry(path: BStr, mode: number, oid: Oid, stage = 0): IndexEntry {
  return {
    path, mode, oid, stage,
    ctimeSec: 0, ctimeNsec: 0, mtimeSec: 0, mtimeNsec: 0, dev: 0, ino: 0, uid: 0, gid: 0, size: 0,
    assumeValid: false, skipWorktree: false, intentToAdd: false,
  };
}

export function sizeForIndex(size: number): number {
  const low = size % 0x100000000;
  // A multiple of 4 GiB must not look like "size unknown".
  return low === 0 && size > 0 ? 0x80000000 : low;
}

export function fillStat(e: StatData, st: Stat): void {
  e.ctimeSec = st.ctimeSec % 0x100000000;
  e.ctimeNsec = st.ctimeNsec;
  e.mtimeSec = st.mtimeSec % 0x100000000;
  e.mtimeNsec = st.mtimeNsec;
  e.dev = st.dev % 0x100000000;
  e.ino = st.ino % 0x100000000;
  e.uid = st.uid % 0x100000000;
  e.gid = st.gid % 0x100000000;
  e.size = sizeForIndex(st.size);
}

export function copyStat(to: StatData, from: StatData): void {
  to.ctimeSec = from.ctimeSec;
  to.ctimeNsec = from.ctimeNsec;
  to.mtimeSec = from.mtimeSec;
  to.mtimeNsec = from.mtimeNsec;
  to.dev = from.dev;
  to.ino = from.ino;
  to.uid = from.uid;
  to.gid = from.gid;
  to.size = from.size;
}
