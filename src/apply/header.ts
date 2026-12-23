import type { BStr } from "../util/bytes.js";
import { S_IFDIR, S_IFLNK, S_IFMT, S_IFREG } from "../platform/types.js";
import { MODE_EXEC, MODE_FILE, MODE_GITLINK, MODE_LINK, MODE_TREE } from "../objects/tree.js";
import { commonName, gitName, isDevNull } from "./names.js";
import { PatchError, type PatchText } from "./text.js";
import type { FilePatch } from "./types.js";

export function emptyPatch(): FilePatch {
  return {
    oldName: null, newName: null, oldMode: 0, newMode: 0, isNew: null, isDelete: null, isRename: false, isCopy: false,
    score: 0, oldOid: "", newOid: "", fromTop: false, isBinary: false, binary: null, hunks: [], added: 0, deleted: 0, crlf: false,
  };
}

/** The modes git knows. */
function canonical(mode: number): number {
  switch (mode & S_IFMT) {
    case S_IFREG: return mode & 0o100 ? MODE_EXEC : MODE_FILE;
    case S_IFLNK: return MODE_LINK;
    case S_IFDIR: return MODE_TREE;
    default: return MODE_GITLINK;
  }
}

type Kind = "new" | "delete" | "rename" | "copy";

/** Reads the lines from "diff --git" up to the first hunk. */
export class GitHeader {
  readonly patch: FilePatch = emptyPatch();
  private readonly common: BStr | null;
  private kind: { is: Kind; at: number } | null = null;
  /** Which of the lines with names were there. */
  /** The lines that have the names. */
  private saw: { old?: number; new?: number } = {};

  constructor(
    private readonly text: PatchText,
    private readonly depth: number,
  ) {
    this.common = commonName(text.current().slice("diff --git ".length), depth);
  }

  read(): FilePatch {
    const { text, patch } = this;
    const first = text.number;
    text.next();
    let any = false;
    while (!text.done && this.line(text.current())) {
      any = true;
      text.next();
    }
    if (patch.oldName === null && patch.newName === null) {
      if (this.common === null) {
        const s = this.depth === 1 ? "" : "s";
        throw this.bad(`git diff header lacks filename information when removing ${this.depth} leading pathname component${s}`);
      }
      if (!any) throw new PatchError(`corrupt patch: empty "diff --git" header at ${text.name}:${first}`);
      patch.oldName = patch.newName = this.common;
    }
    patch.isNew ??= false;
    patch.isDelete ??= false;
    if ((patch.newName === null && !patch.isDelete) || (patch.oldName === null && !patch.isNew)) throw this.bad("git diff header lacks filename information");
    this.ordered();
    patch.fromTop = true;
    return patch;
  }

  private bad(message: string): PatchError {
    return new PatchError(`${message} at ${this.text.where()}`);
  }

  private ordered(): void {
    const { kind, saw } = this;
    const [mark, before] = kind?.is === "new" ? ["---", saw.old] : kind?.is === "delete" ? ["+++", saw.new] : [];
    if (kind && before !== undefined && before < kind.at) {
      throw new PatchError(`git diff header has "${mark}" before "${kind.is === "new" ? "new" : "deleted"} file mode" at ${this.text.name}:${kind.at}`);
    }
  }

  private is(kind: Kind): void {
    const { text } = this;
    if (this.kind && this.kind.is !== kind) throw new PatchError(`inconsistent header lines ${this.kind.at} and ${text.number}`);
    this.kind ??= { is: kind, at: text.number };
  }

  private mode(rest: BStr): number {
    const m = /^[ \t]*([0-7]+)(?:[ \t\r]|$)/.exec(rest);
    if (!m) throw new PatchError(`invalid mode at ${this.text.where()}: ${this.text.rest(this.text.current().length - rest.length)}`);
    return canonical(parseInt(m[1]!, 8) >>> 0);
  }

  private line(line: BStr): boolean {
    const { patch, depth, common } = this;
    const after = (start: string): BStr | null => (line.startsWith(start) ? line.slice(start.length) : null);
    let rest: BStr | null;
    if (line.startsWith("@@ -")) return false;
    if ((rest = after("index ")) !== null) this.ids(rest);
    else if ((rest = after("--- ")) !== null) {
      patch.oldName = this.sameName(rest, patch.oldName, patch.isNew === true, "old");
      this.saw.old ??= this.text.number;
    } else if ((rest = after("+++ ")) !== null) {
      patch.newName = this.sameName(rest, patch.newName, patch.isDelete === true, "new");
      this.saw.new ??= this.text.number;
    } else if ((rest = after("old mode ")) !== null) patch.oldMode = this.mode(rest);
    else if ((rest = after("new mode ")) !== null) patch.newMode = this.mode(rest);
    else if ((rest = after("deleted file mode ")) !== null) {
      this.is("delete");
      patch.isDelete = true;
      patch.oldName ??= common;
      patch.oldMode = this.mode(rest);
    } else if ((rest = after("new file mode ")) !== null) {
      this.is("new");
      patch.isNew = true;
      patch.newName ??= common;
      patch.newMode = this.mode(rest);
    } else if ((rest = after("rename from ") ?? after("rename old ")) !== null) {
      this.is("rename");
      patch.isRename = true;
      patch.oldName = gitName(rest, Math.max(0, depth - 1));
    } else if ((rest = after("rename to ") ?? after("rename new ")) !== null) {
      this.is("rename");
      patch.isRename = true;
      patch.newName = gitName(rest, Math.max(0, depth - 1));
    } else if ((rest = after("copy from ")) !== null) {
      this.is("copy");
      patch.isCopy = true;
      patch.oldName = gitName(rest, Math.max(0, depth - 1));
    } else if ((rest = after("copy to ")) !== null) {
      this.is("copy");
      patch.isCopy = true;
      patch.newName = gitName(rest, Math.max(0, depth - 1));
    } else if ((rest = after("similarity index ") ?? after("dissimilarity index ")) !== null) {
      const n = Number(/^[ \t]*\+?(\d+)/.exec(rest)?.[1] ?? 0);
      if (n <= 100) patch.score = n;
    } else return false;
    return true;
  }

  private ids(rest: BStr): void {
    const m = /^([0-9a-fA-F,]*?)\.\.([^ \t\r]*)(?: (.*))?$/.exec(rest);
    if (!m || m[1]!.length > 64 || m[2]!.length > 64) return;
    this.patch.oldOid = m[1]!;
    this.patch.newOid = m[2]!;
    if (m[3] !== undefined) this.patch.oldMode = this.mode(m[3]);
  }

  /** The name on a "---" or "+++" line, which must agree with what is known. */
  private sameName(rest: BStr, known: BStr | null, missing: boolean, side: "old" | "new"): BStr | null {
    if (known === null && !missing) return gitName(rest, this.depth);
    if (known === null) {
      if (isDevNull(rest)) return null;
      throw this.bad("git apply: bad git-diff - expected /dev/null");
    }
    if (missing) throw this.bad(`git apply: bad git-diff - expected /dev/null, got ${known}`);
    if (gitName(rest, this.depth) !== known) throw this.bad(`git apply: bad git-diff - inconsistent ${side} filename`);
    return known;
  }
}
