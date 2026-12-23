import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { decode85, lineLength } from "../diff/binary.js";
import { checkWs, describeWs, type WsRule } from "../diff/whitespace.js";
import { emptyPatch, GitHeader } from "./header.js";
import { traditionalNames, type NameRules } from "./names.js";
import { PatchError, type PatchText } from "./text.js";
import type { BinaryChange, FilePatch, PatchHunk } from "./types.js";

export interface ParseRules {
  names: NameRules;
  /** Do not believe the counts in hunk headers. */
  recount: boolean;
  /** Reads the patch backwards: removed lines are the new ones. */
  reverse: boolean;
  /** The patch is to be used, not only to be described. */
  applying: boolean;
  /** What counts as an error in this file; null when nobody wants to know. */
  whitespace(patch: FilePatch): WsRule | null;
  /** Look at unchanged lines too. */
  context: boolean;
  /** A new line with whitespace errors. */
  onBadLine(at: number, problem: string, line: BStr): void;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MAX_BINARY = 1024 * 1024 * 1023;

const reversedChar: Record<string, string> = { "+": "-", "-": "+" };

/** Turn a patch around. */
export function reversed(p: FilePatch): FilePatch {
  return {
    ...p,
    oldName: p.newName, newName: p.oldName, oldMode: p.isDelete ? 0 : p.newMode || p.oldMode, newMode: p.newMode || p.isDelete ? p.oldMode : 0, isNew: p.isDelete, isDelete: p.isNew,
    oldOid: p.newOid, newOid: p.oldOid, added: p.deleted, deleted: p.added,
    binary: p.binary && (p.binary.back ? { forward: p.binary.back, back: p.binary.forward } : { forward: p.binary.forward, back: null }),
    hunks: p.hunks.map((h) => ({
      ...h, oldStart: h.newStart, oldCount: h.newCount, newStart: h.oldStart, newCount: h.oldCount,
      lines: h.lines.map((l) => (reversedChar[l[0]!] ?? l[0]!) + l.slice(1)),
    })),
  };
}

/** Reads one file's patch after the other. */
export class PatchReader {
  constructor(
    private readonly ctx: Context,
    private readonly text: PatchText,
    private readonly rules: ParseRules,
  ) {}

  /** The next patch, or null at the end of the input. */
  next(): FilePatch | null {
    const p = this.header();
    if (!p) return null;
    const { text, rules } = this;
    while (text.startsWith("@@ -")) p.hunks.push(this.hunk(p));
    if (p.hunks.length === 0) {
      if (text.startsWith("GIT binary patch\n")) {
        if (!this.binary(p)) return null;
      } else if (this.binaryNote()) p.isBinary = true;
      else if (rules.applying && !(p.isNew || p.isDelete || p.isRename || p.isCopy || (p.oldMode && p.newMode && p.oldMode !== p.newMode))) {
        throw new PatchError(`patch with only garbage at ${text.where()}`);
      }
    }
    const removes = p.hunks.some((h) => h.oldCount > 0);
    const adds = p.hunks.some((h) => h.newCount > 0);
    if (removes || p.hunks.length !== 1) p.isNew ??= false;
    if (adds || p.hunks.length !== 1) p.isDelete ??= false;
    const lead = (p.fromTop ? "" : rules.names.prefix) + rules.names.root;
    if (p.isNew && removes) throw new PatchError(`new file ${lead}${p.newName} depends on old contents`);
    if (p.isDelete && adds) throw new PatchError(`deleted file ${lead}${p.oldName} still has contents`);
    return p;
  }

  private header(): FilePatch | null {
    const { text, rules } = this;
    for (; !text.done; text.next()) {
      if (text.startsWith("@@ -")) {
        const line = text.current();
        if (text.whole && HUNK.test(line)) throw new PatchError(`patch fragment without header at ${text.where()}: ${line}`);
      } else if (text.startsWith("diff --git ")) return new GitHeader(text, rules.names.strip ?? 1).read();
      else if (text.startsWith("--- ") && text.startsWithAt(text.following(1), "+++ ") && text.startsWithAt(text.following(2), "@@ -")) {
        const where = text.where();
        const before = text.current().slice(4);
        text.next();
        const names = traditionalNames(before, text.current().slice(4), rules.names);
        text.next();
        if (!names) throw new PatchError(`unable to find filename in patch at ${where}`);
        return { ...emptyPatch(), ...names };
      }
    }
    return null;
  }

  // ---- hunks

  private hunk(p: FilePatch): PatchHunk {
    const { text, rules } = this;
    const m = HUNK.exec(text.current());
    const corrupt = (): PatchError => new PatchError(`corrupt patch at ${text.where()}`);
    const counts = m && [m[1]!, m[2] ?? "1", m[3]!, m[4] ?? "1"].map(Number);
    if (!counts || counts.some((n) => n >= 2 ** 64)) throw corrupt();
    const h: PatchHunk = { oldStart: counts[0]!, oldCount: counts[1]!, newStart: counts[2]!, newCount: counts[3]!, source: "", lines: [], lead: 0, trail: 0, at: text.number, rejected: false };
    const start = text.position;
    text.next();
    if (rules.recount) this.recount(h);

    let old = h.oldCount;
    let now = h.newCount;
    let added = 0;
    let deleted = 0;
    let trail = 0;
    let rule = rules.whitespace(p);
    while (old !== 0 || now !== 0) {
      if (text.done || !text.whole) throw corrupt();
      const line = text.current();
      switch (line[0]) {
        case undefined:
        case " ":
          old--;
          now--;
          if (added + deleted === 0) h.lead++;
          trail++;
          h.lines.push(line === "" ? " \n" : line + "\n");
          break;
        case "-":
          deleted++;
          old--;
          trail = 0;
          h.lines.push(line + "\n");
          break;
        case "+":
          added++;
          now--;
          trail = 0;
          h.lines.push(line + "\n");
          break;
        case "\\":
          // "\ No newline at end of file", in whatever language.
          if (line.length < 11) throw corrupt();
          this.withoutNewline(h);
          break;
        default:
          throw corrupt();
      }
      if (line.endsWith("\r") && line[0] !== (rules.reverse ? "-" : "+") && !p.crlf && !text.startsWithAt(text.following(1), "\\ ")) {
        p.crlf = true;
        rule = rules.whitespace(p);
      }
      if (rule && (line[0] === (rules.reverse ? "-" : "+") || (rules.context && (line[0] ?? " ") === " "))) this.checkLine(line, rule);
      text.next();
    }
    if (h.lines.length && text.startsWith("\\") && text.current().length >= 11) {
      this.withoutNewline(h);
      text.next();
    }
    if (added + deleted === 0 && !rules.recount) throw corrupt();
    h.source = text.since(start);
    h.trail = trail;
    p.added += added;
    p.deleted += deleted;
    return h;
  }

  private checkLine(line: BStr, rule: WsRule): void {
    const { text } = this;
    const incomplete = text.startsWithAt(text.following(1), "\\ ");
    const body = line.slice(1) + (incomplete ? "" : "\n");
    const bad = checkWs(body, rule);
    // Without a newline the last character is not shown, unless that is the error.
    if (bad.size) this.rules.onBadLine(text.number, describeWs(bad), line.slice(1, incomplete && !bad.has("incompleteLine") ? -1 : undefined));
  }

  private withoutNewline(h: PatchHunk): void {
    const last = h.lines.length - 1;
    if (last >= 0) h.lines[last] = h.lines[last]!.replace(/\n$/, "");
  }

  /** Count the lines of a hunk instead of believing its header. */
  private recount(h: PatchHunk): void {
    const { text } = this;
    let old = 0;
    let now = 0;
    for (let n = 0; ; n++) {
      const at = text.following(n);
      const c = text.charAt(at);
      if (c === "") break;
      if (c === " " || c === "\n") {
        old++;
        now++;
      } else if (c === "-") old++;
      else if (c === "+") now++;
      else if (c === "\\") continue;
      else if (text.startsWithAt(at, "@@ ") || text.startsWithAt(at, "diff ")) break;
      else {
        this.ctx.warning(`recount: unexpected line: ${text.lineAt(at)}`);
        return;
      }
    }
    h.oldCount = old;
    h.newCount = now;
  }

  // ---- binary patches

  private binaryNote(): boolean {
    const { text } = this;
    const line = text.current();
    if (!(/^Binary files .* differ\r?$/.test(line) || /^Files .* differ\r?$/.test(line))) return false;
    text.next();
    return true;
  }

  private binary(p: FilePatch): boolean {
    const { text } = this;
    const at = text.where();
    text.next();
    const forward = this.binaryChange();
    if (forward === "corrupt") return false;
    if (!forward) {
      this.ctx.error(`unrecognized binary patch at ${at}`);
      return false;
    }
    const back = this.binaryChange();
    if (back === "corrupt") return false;
    p.isBinary = true;
    p.binary = { forward, back };
    return true;
  }

  private binaryChange(): BinaryChange | "corrupt" | null {
    const { text } = this;
    const m = /^(literal|delta) (\d+)/.exec(text.current());
    if (!m) return null;
    text.next();
    const size = Number(m[2]);
    const parts: Uint8Array[] = [];
    let total = 0;
    const corrupt = (): "corrupt" => {
      this.ctx.error(`corrupt binary patch at ${text.where()}: ${text.current()}`);
      return "corrupt";
    };
    for (;;) {
      if (text.done) return corrupt();
      const line = text.current();
      if (line === "") break;
      const n = lineLength(line[0]!);
      const body = line.slice(1);
      if (!text.whole || n === 0 || body.length % 5 || n > (body.length / 5) * 4 || n <= (body.length / 5) * 4 - 4) return corrupt();
      const bytes = decode85(body, n);
      if (!bytes) return corrupt();
      parts.push(bytes);
      total += n;
      text.next();
    }
    const packed = new Uint8Array(total);
    let at = 0;
    for (const b of parts) {
      packed.set(b, at);
      at += b.length;
    }
    if (size > MAX_BINARY) throw new PatchError("patch too large");
    const data = this.inflated(packed, size);
    if (!data) return corrupt();
    text.next();
    return { kind: m[1] as "literal" | "delta", data };
  }

  private inflated(packed: Uint8Array, size: number): Uint8Array | null {
    try {
      const { data } = this.ctx.platform.zlib.inflate(packed, size);
      return data.length === size ? data : null;
    } catch {
      return null;
    }
  }
}
