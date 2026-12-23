import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { SeriesOptions, Threading } from "./series-options.js";

/** Headers that make the mails of a series answers to one another. */
export class Thread {
  private readonly style: Threading;
  private readonly replyTo: BStr | null;
  private readonly tail: BStr;
  /** Everything the next mail refers to, oldest first. */
  private readonly references: BStr[] = [];
  private last: BStr | null = null;

  constructor(repo: Repository, o: SeriesOptions) {
    this.style = o.threading;
    this.replyTo = o.replyTo === null ? null : cleanId(o.replyTo);
    if (this.replyTo !== null) this.references.push(this.replyTo);
    this.tail = this.style === "none" ? "" : `${Math.floor(repo.ctx.platform.now() / 1000)}.git.${repo.ident("committer").email}`;
  }

  /** Headers for the next mail; `commit` is null for the cover letter. */
  next(commit: Oid | null): BStr {
    const { style, references } = this;
    const id = style === "none" ? null : `${commit ?? "cover"}.${this.tail}`;
    let out = id === null ? "" : `Message-ID: <${id}>\n`;
    const parent = this.last ?? this.replyTo;
    if (parent !== null) out += `In-Reply-To: <${parent}>\nReferences: ${references.map((r) => `<${r}>`).join("\n\t")}\n`;
    if (id === null) return out;
    if (style === "deep" || commit === null || (this.last === null && this.replyTo === null)) {
      references.push(id);
      this.last = id;
    }
    return out;
  }
}

/** A message id without blanks and brackets around it. */
function cleanId(text: BStr): BStr {
  const id = text.replace(/^[ \t\n\r\v\f<]+/, "").replace(/[ \t\n\r\v\f>]+$/, "");
  if (id === "") throw fatal(`insane in-reply-to: ${text}`);
  return id;
}
