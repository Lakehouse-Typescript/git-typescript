import type { DiffContext } from "../diff/diffcore.js";
import { DriverSet } from "../diff/driver.js";
import { convertedText } from "../diff/textconv.js";
import type { DiffSide } from "../diff/types.js";
import type { Oid } from "../objects/hash.js";
import { S_IFMT, S_IFREG } from "../platform/types.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { Attributes } from "./attributes.js";
import { Converter } from "./convert.js";
import { WorkTree } from "./worktree.js";

/** Stored files the way a checkout or a diff shows them. */
export class BlobView {
  private converter: Converter | null = null;
  private readonly cx: DiffContext;
  constructor(private readonly repo: Repository) {
    this.cx = { wt: repo.workTree === null ? null : new WorkTree(repo) };
  }

  /** What a checkout would write to `path`. */
  filtered(path: BStr, mode: number, oid: Oid, data: Uint8Array): Uint8Array {
    if ((mode & S_IFMT) !== S_IFREG) return data;
    this.converter ??= new Converter(this.repo, new Attributes(this.repo));
    return this.converter.toWorktree(path, data, { blob: oid });
  }

  /** The text its diff driver makes of a file, or null when that has no program for it. */
  text(path: BStr, mode: number, oid: Oid, file?: BStr): Uint8Array | null {
    const side: DiffSide = { path, mode, oid, dirty: 0, ...(file === undefined ? {} : { file }) };
    const driver = DriverSet.of(this.repo, this.cx).converter(side);
    if (!driver) return null;
    if (this.repo.odb.typeOf(oid) !== "blob") side.data = this.repo.odb.read(oid).data;
    return unbin(convertedText(side, driver, { repo: this.repo }, this.cx));
  }

  /** `path` itself when the file there is what the index says it is. */
  checkedOut(path: BStr): BStr | null {
    const { wt } = this.cx;
    const ix = this.repo.readIndex();
    const e = ix.get(path);
    const st = wt && e ? wt.lstat(path) : null;
    return st && wt!.isUnchanged(ix, e!, st) ? path : null;
  }
}
