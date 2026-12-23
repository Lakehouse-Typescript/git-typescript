import { messageOf } from "../commit/draft.js";
import { commentLines, commentPrefix } from "../commit/message.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import type { RebaseState } from "./rebase-state.js";
import type { TodoItem } from "./todo.js";

const ALL = "message-squash";
const ONLY = "message-fixup";
const CHAIN = "current-fixups";

const isAre = (n: number): string => `This is a combination of ${n} commits.`;
const kept = (n: number): string => (n === 1 ? "This is the 1st commit message:" : `This is the commit message #${n}:`);
const skipped = (n: number): string => (n === 1 ? "The 1st commit message will be skipped:" : `The commit message #${n} will be skipped:`);

/** Messages of commits that are melded into one, as long as more may follow. */
export class SquashChain {
  private readonly prefix: BStr;

  constructor(
    private readonly repo: Repository,
    private readonly state: RebaseState,
  ) {
    this.prefix = commentPrefix(repo);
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

  private heading(text: string): BStr {
    return `${this.prefix} ${text}\n`;
  }
  private comment(text: BStr): BStr {
    return text.split("\n").map((l, i, all) => (i === all.length - 1 && l === "" ? "" : l.startsWith(this.prefix) ? l : commentLines(l === "" ? "\n" : l, this.prefix).slice(0, -1))).join("\n");
  }

  /** Meld `t` into the commit `head`. */
  add(t: TodoItem, head: Oid): void {
    const { repo, state } = this;
    const message = messageOf(repo, t.oid!);
    const replaces = t.kind === "fixup" && t.flag !== "";
    const count = this.length + 2;
    const squashing = t.kind === "squash" || (replaces && this.squashes);
    let text: BStr;
    if (count > 2) {
      text = this.recount(this.text, count);
      if (replaces && !squashing) text = this.skipAll(text);
    } else {
      const first = messageOf(repo, head).replace(/^(?:[ \t\r\f\v]*\n)+/, "");
      const body = replaces ? `${this.heading(skipped(1))}\n${this.comment(first)}` : `${this.heading(kept(1))}\n${first}`;
      text = this.heading(isAre(count)) + body;
      if (t.kind === "fixup" && !replaces) state.write(ONLY, first);
    }
    if (t.kind === "fixup" && !replaces) text += `\n${this.heading(skipped(count))}\n${this.comment(message)}`;
    else {
      // The part before the message proper only says what the commit is for.
      const marker = (squashing ? /^(?:squash|fixup|amend)! .*(?:\n+|$)/ : /^amend! .*(?:\n+|$)/).exec(message);
      const subject = marker ? marker[0].replace(/\n+$/, "") : "";
      const shown = marker ? this.comment(subject) + message.slice(subject.length) : message;
      text += `\n${this.heading(kept(count))}\n${shown}`;
      if (squashing || t.flag === "-c") state.remove(ONLY);
      else state.write(ONLY, marker ? message.slice(marker[0].length) : message);
    }
    state.write(ALL, text);
    const chain = state.read(CHAIN) ?? "";
    state.write(CHAIN, `${chain}${chain === "" ? "" : "\n"}${t.kind} ${t.oid}`);
  }

  private recount(text: BStr, count: number): BStr {
    const nl = text.indexOf("\n") + 1;
    return text.startsWith(`${this.prefix} This is a combination of `) ? this.heading(isAre(count)) + text.slice(nl) : text;
  }

  /** Where the message of each commit starts, with its heading. */
  private parts(text: BStr): { at: number; body: number; n: number; kept: boolean }[] {
    const out: { at: number; body: number; n: number; kept: boolean }[] = [];
    let from = 0;
    for (let n = 1; ; n++) {
      const a = this.find(text, this.heading(kept(n)), from);
      const b = this.find(text, this.heading(skipped(n)), from);
      if (a < 0 && b < 0) return out;
      const isKept = b < 0 || (a >= 0 && a < b);
      const at = isKept ? a : b;
      from = at + this.heading(isKept ? kept(n) : skipped(n)).length;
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
      const lead = body.startsWith("\n") ? "\n" : "";
      out += this.heading(skipped(p.n)) + (p.kept ? lead + this.comment(body.slice(lead.length)) : body) + (next ? "\n" : "");
    });
    return out;
  }

  /** The last commit is left out after all. */
  dropLast(): void {
    const { state } = this;
    const entries = this.entries();
    entries.pop();
    if (entries.length === 0) {
      this.forget();
      return;
    }
    const text = this.text;
    const parts = this.parts(text);
    const last = parts[entries.length + 1];
    state.write(ALL, this.recount(last ? text.slice(0, Math.max(last.at - 1, 0)) : text, entries.length + 1));
    state.write(CHAIN, entries.join("\n"));
  }
}
