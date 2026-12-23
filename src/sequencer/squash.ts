import { messageOf } from "../commit/draft.js";
import { commentPrefix } from "../commit/message.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { RebaseState } from "./rebase-state.js";
import { purpose, SquashText, withoutBlankStart } from "./squash-text.js";
import type { TodoItem } from "./todo.js";

const ALL = "message-squash";
const ONLY = "message-fixup";
const CHAIN = "current-fixups";

/** Messages of commits that are melded into one, as long as more may follow. */
export class SquashChain {
  private readonly prefix: BStr;
  private readonly t: SquashText;

  constructor(
    private readonly repo: Repository,
    private readonly state: RebaseState,
  ) {
    this.prefix = commentPrefix(repo);
    this.t = new SquashText(this.prefix);
  }

  private entries(): BStr[] {
    return (this.state.read(CHAIN) ?? "").split("\n").filter((l) => l !== "");
  }
  /** How many commits were added to the first one. */
  get length(): number {
    return this.entries().length;
  }
  private get squashes(): boolean {
    return this.entries().some((l) => l.startsWith("squash "));
  }
  /** Whether somebody has to look at the text. */
  get edits(): boolean {
    return this.entries().some((l) => /^(?:squash|fixup -c) /.test(l));
  }
  /** All messages with notes about them. */
  get text(): BStr {
    return this.state.read(ALL) ?? "";
  }
  get file(): BStr {
    return this.state.path(ALL);
  }
  /** The message to use when nobody needs to look at it. */
  get single(): BStr | null {
    return this.state.read(ONLY);
  }

  forget(): void {
    for (const f of [ALL, ONLY, CHAIN]) this.state.remove(f);
  }

  /** Meld `t` with its `message` into the commit `head`. `complete` finishes a message that is used as it is. */
  add(t: TodoItem, message: BStr, head: Oid, complete: (message: BStr) => BStr): void {
    const { repo, state } = this;
    const replaces = t.kind === "fixup" && t.flag !== "";
    const count = this.length + 2;
    const squashing = t.kind === "squash" || (replaces && this.squashes);
    if (replaces && !squashing) message = complete(message);
    let text: BStr;
    if (count > 2) {
      text = this.recount(this.text, count);
      if (replaces && !squashing) text = this.skipAll(text);
    } else {
      const first = withoutBlankStart(messageOf(repo, head));
      const body = replaces ? `${this.t.skipped(1)}\n${this.t.comment(first)}` : `${this.t.kept(1)}\n${first}`;
      text = this.t.combination(count) + body;
      if (t.kind === "fixup" && !replaces) state.write(ONLY, first);
    }
    if (t.kind === "fixup" && !replaces) text += `\n${this.t.skipped(count)}\n${this.t.comment(message)}`;
    else {
      // The first paragraph may only say what the commit is for.
      const { rest } = purpose(message, squashing);
      text += `\n${this.t.kept(count)}\n${this.t.commentPurpose(message, squashing)}`;
      if (squashing || t.flag === "-c") state.remove(ONLY);
      else if (count === 2 || this.single !== null) state.write(ONLY, rest);
    }
    state.write(ALL, text);
    const chain = state.read(CHAIN) ?? "";
    state.write(CHAIN, `${chain}${chain === "" ? "" : "\n"}${t.kind}${t.flag === "-c" ? " -c" : ""} ${t.oid}`);
  }

  private recount(text: BStr, count: number): BStr {
    const nl = text.indexOf("\n") + 1;
    return text.startsWith(`${this.prefix} This is a combination of `) ? this.t.combination(count) + text.slice(nl) : this.t.combination(count).slice(0, -1) + text;
  }

  /** Where the message of each commit starts, with its heading. */
  private parts(text: BStr): { at: number; body: number; n: number; kept: boolean }[] {
    const out: { at: number; body: number; n: number; kept: boolean }[] = [];
    let from = 0;
    for (let n = 1; ; n++) {
      const a = this.find(text, this.t.kept(n), from);
      const b = this.find(text, this.t.skipped(n), from);
      if (a < 0 && b < 0) return out;
      const isKept = b < 0 || (a >= 0 && a < b);
      const at = isKept ? a : b;
      from = at + (isKept ? this.t.kept(n) : this.t.skipped(n)).length;
      out.push({ at, body: from, n, kept: isKept });
    }
  }
  private find(text: BStr, heading: BStr, from: number): number {
    if (from === 0 && text.startsWith(heading)) return 0;
    const at = text.indexOf(`\n${heading}`, Math.max(from - 1, 0));
    return at < 0 ? -1 : at + 1;
  }

  /** Turn all messages so far into comments. */
  private skipAll(text: BStr): BStr {
    const parts = this.parts(text);
    let out = parts.length ? text.slice(0, parts[0]!.at) : text;
    parts.forEach((p, i) => {
      const next = parts[i + 1];
      const body = text.slice(p.body, next ? next.at - 1 : text.length);
      out += this.t.skipped(p.n) + (p.kept ? this.commentRest(body) : body) + (next ? "\n" : "");
    });
    return out;
  }

  /** Comment a message except for the comments it starts with. */
  private commentRest(body: BStr): BStr {
    let at = body.startsWith("\n") ? 1 : 0;
    while (body.startsWith(this.prefix, at)) at = body.indexOf("\n", at) + 1 || body.length;
    return body.slice(0, at) + this.t.comment(body.slice(at));
  }

  /** The last commit is left out after all; `head` is what the ones before it made. */
  dropLast(head: Oid): void {
    const entries = this.entries();
    entries.pop();
    this.state.write(ALL, messageOf(this.repo, head));
    this.state.write(CHAIN, entries.join("\n"));
  }
}
