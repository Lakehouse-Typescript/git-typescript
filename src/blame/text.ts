import type { DiffOptions } from "../diff/options.js";
import type { ShowContext } from "../diff/output.js";
import { convertedBlob } from "../diff/textconv.js";
import { bin, splitLines, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Draft } from "./history.js";
import type { Origin } from "./origin.js";

/** The lines of file versions, read when they are needed. */
export class Texts {
  private readonly known = new Map<Origin, BStr[]>();
  /** How many were read. */
  reads = 0;

  constructor(
    private readonly opts: DiffOptions,
    private readonly cx: ShowContext,
    private readonly draft: Draft | null,
  ) {}

  of(o: Origin): BStr[] {
    let l = this.known.get(o);
    if (!l) {
      this.reads++;
      this.known.set(o, (l = splitLines(this.read(o))));
    }
    return l;
  }
  /** `to` has the same content. */
  move(from: Origin, to: Origin): void {
    const l = this.known.get(from);
    if (l && !this.known.has(to)) this.known.set(to, l);
  }
  drop(o: Origin): void {
    this.known.delete(o);
  }

  private read(o: Origin): BStr {
    if (o.commit === this.draft?.node) return this.draft.text;
    const repo = this.opts.repo!;
    const text = this.opts.textconv ? convertedBlob(repo, o, this.opts, this.cx) : null;
    if (text !== null) return text;
    const found = repo.odb.tryRead(o.oid);
    if (!found) throw fatal(`Cannot read blob ${o.oid} for path ${o.path}`, "OBJECT_NOT_FOUND");
    return bin(found.data);
  }
}
