import type { ObjectType, Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { bin, bytesEqual, unbin, fromHex, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { shQuote } from "../util/quote.js";
import type { LateFiles } from "./late.js";
import type { Attributes, AttrValue } from "./attributes.js";
import { FilterPool } from "./filter-process.js";

/** Translation between work-tree files and stored blobs: line endings, $Id$, encodings and filters. */

type Eol = "lf" | "crlf";
/** What happens to one file. */
export interface Plan {
  text: "binary" | "text" | "auto";
  /** Line ending wanted in the work tree. */
  out: Eol;
  ident: boolean;
  encoding: BStr | null;
  filter: BStr | null;
}

interface Stats {
  nul: number;
  loneCr: number;
  loneLf: number;
  crlf: number;
  printable: number;
  nonprintable: number;
}

function gather(b: Uint8Array): Stats {
  const s: Stats = { nul: 0, loneCr: 0, loneLf: 0, crlf: 0, printable: 0, nonprintable: 0 };
  const n = b.length;
  for (let i = 0; i < n; i++) {
    const c = b[i]!;
    if (c === 13) {
      if (b[i + 1] === 10) {
        s.crlf++;
        i++;
      } else s.loneCr++;
    } else if (c === 10) s.loneLf++;
    else if (c === 127) s.nonprintable++;
    else if (c < 32) {
      if (c === 8 || c === 9 || c === 27 || c === 12) s.printable++;
      else {
        if (c === 0) s.nul++;
        s.nonprintable++;
      }
    } else s.printable++;
  }
  // A trailing DOS end-of-file mark is not a sign of binary data.
  if (n >= 1 && b[n - 1] === 26) s.nonprintable--;
  return s;
}

function looksBinary(s: Stats): boolean {
  return s.loneCr > 0 || s.nul > 0 || s.printable >> 7 < s.nonprintable;
}

/** Text that has CRLF somewhere. */
export function isCrlfText(b: Uint8Array): boolean {
  if (b.indexOf(13) < 0) return false;
  const s = gather(b);
  return s.crlf > 0 && !looksBinary(s);
}

/** Quick test used all over: a NUL in the first 8000 bytes. */
export function isBinary(b: Uint8Array): boolean {
  const i = b.indexOf(0);
  return i >= 0 && i < 8000;
}

function dropCr(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) if (b[i] !== 13 || b[i + 1] !== 10) out[n++] = b[i]!;
  return out.subarray(0, n);
}

function addCr(b: Uint8Array, count: number): Uint8Array {
  const out = new Uint8Array(b.length + count);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 10 && b[i - 1] !== 13) out[n++] = 13;
    out[n++] = b[i]!;
  }
  return out.subarray(0, n);
}

function normalizeEncoding(e: BStr): string {
  return e.toUpperCase().replace(/^UTF(\d)/, "UTF-$1");
}
const BOMS: Record<string, [Uint8Array, Uint8Array]> = {
  "UTF-16": [Uint8Array.of(0xfe, 0xff), Uint8Array.of(0xff, 0xfe)],
  "UTF-32": [Uint8Array.of(0, 0, 0xfe, 0xff), Uint8Array.of(0xff, 0xfe, 0, 0)],
};
const starts = (b: Uint8Array, p: Uint8Array): boolean => p.every((x, i) => b[i] === x);

/** Text of `b` in a named encoding, or null when it cannot be decoded. */
export function decodeText(b: Uint8Array, encoding: string): string | null {
  const e = normalizeEncoding(encoding);
  try {
    if (e.startsWith("UTF-32")) return decode32(b, e);
    let label = e;
    let data = b;
    if (e === "UTF-16") {
      if (starts(b, BOMS["UTF-16"]![0])) [label, data] = ["utf-16be", b.subarray(2)];
      else if (starts(b, BOMS["UTF-16"]![1])) [label, data] = ["utf-16le", b.subarray(2)];
      else label = "utf-16be";
    } else if (e === "UTF-16LE-BOM") [label, data] = ["utf-16le", starts(b, BOMS["UTF-16"]![1]) ? b.subarray(2) : b];
    else if (e === "UTF-16BE-BOM") [label, data] = ["utf-16be", starts(b, BOMS["UTF-16"]![0]) ? b.subarray(2) : b];
    if (/^(ISO-?8859-?1|ISO_8859-1|LATIN-?1|L1)$/.test(e)) return bin(b);
    if (/^(US-)?ASCII$/.test(e)) return b.every((x) => x < 128) ? bin(b) : null;
    if (/^EUC-?JP$/.test(e)) label = "euc-jp";
    const jis = /^(SHIFT[-_]?JIS|SJIS)$/.test(e);
    if (jis || e === "CP932") label = "shift_jis";
    if (/^ISO-?2022-?JP$/.test(e)) label = "iso-2022-jp";
    if (/^ISO-?8859-?(\d+)$/.test(e)) label = "iso-8859-" + /(\d+)$/.exec(e)![1];
    if (/^CP(125\d)$/.test(e)) label = "windows-" + e.slice(2);
    label = label.toLowerCase();
    // With ignoreBOM Node drops a leading 0xff of windows-1252 text.
    const text = new TextDecoder(label, { fatal: true, ignoreBOM: label.startsWith("utf") }).decode(data);
    const plain = /^(shift_jis|ibm866|cp866)$/.test(label) && movesControls(label) ? text.replace(/[\x1a\x1c\x7f]/g, (c) => (c === "\x1c" ? "\x1a" : c === "\x7f" ? "\x1c" : "\x7f")) : text;
    return jis ? plain.replace(/[\\~～∥－￠￡￢]/g, (c) => STRICT_JIS[c]!) : plain;
  } catch {
    return null;
  }
}

/** Decoders know what Windows made of Shift-JIS; under its own name it has a yen sign where ASCII has the backslash. */
const STRICT_JIS: Record<string, string> = { "\\": "¥", "~": "‾", "～": "〜", "∥": "‖", "－": "−", "￠": "¢", "￡": "£", "￢": "¬" };

/** Some decoders know the control characters of old PCs, which trade places with three of the usual ones. */
const movesControls = (label: string): boolean => new TextDecoder(label).decode(Uint8Array.of(0x1a)) === "\x1c";

function decode32(b: Uint8Array, e: string): string | null {
  let little = e.startsWith("UTF-32LE");
  let at = 0;
  if (e === "UTF-32" && starts(b, BOMS["UTF-32"]![1])) {
    little = true;
    at = 4;
  } else if (e === "UTF-32" && starts(b, BOMS["UTF-32"]![0])) at = 4;
  if (b.length % 4) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  let s = "";
  for (; at < b.length; at += 4) {
    const c = v.getUint32(at, little);
    if (c > 0x10ffff) return null;
    s += String.fromCodePoint(c);
  }
  return s;
}

const reverse = new Map<string, Map<string, number[]> | null>();
/** Encode text; null when the encoding is unknown or lacks a character. */
export function encodeText(s: string, encoding: string): Uint8Array | null {
  const e = normalizeEncoding(encoding);
  if (e === "UTF-8") return new TextEncoder().encode(s);
  const wide = (little: boolean, bom: boolean): Uint8Array => {
    const out = new Uint8Array(s.length * 2 + (bom ? 2 : 0));
    const v = new DataView(out.buffer);
    let at = 0;
    if (bom) v.setUint16((at += 2) - 2, 0xfeff, little);
    for (let i = 0; i < s.length; i++, at += 2) v.setUint16(at, s.charCodeAt(i), little);
    return out;
  };
  switch (e) {
    case "UTF-16": return wide(true, true);
    case "UTF-16LE": return wide(true, false);
    case "UTF-16BE": return wide(false, false);
    case "UTF-16LE-BOM": return wide(true, true);
    case "UTF-16BE-BOM": return wide(false, true);
  }
  if (e.startsWith("UTF-32")) {
    const cps = [...s].map((c) => c.codePointAt(0)!);
    const little = e !== "UTF-32BE";
    if (e === "UTF-32") cps.unshift(0xfeff);
    const out = new Uint8Array(cps.length * 4);
    const v = new DataView(out.buffer);
    cps.forEach((c, i) => v.setUint32(i * 4, c, little));
    return out;
  }
  if (/^(ISO-?8859-?1|ISO_8859-1|LATIN-?1|L1)$/.test(e)) return /[^\x00-\xff]/.test(s) ? null : unbin(s);
  if (/^(US-)?ASCII$/.test(e)) return /[^\x00-\x7f]/.test(s) ? null : unbin(s);
  if (/^ISO-?2022-?JP$/.test(e)) return encodeIso2022jp(s);
  // Everything else: build a reverse table from the decoder.
  let table = reverse.get(e);
  if (table === undefined) {
    table = new Map();
    for (let a = 0; a < 256; a++) {
      const one = decodeText(Uint8Array.of(a), e);
      if (one !== null && one.length === 1) {
        table.set(one, [a]);
        continue;
      }
      // CP932 has the characters of these two rows again at 0xfa.
      if (a < 0x80 || (e === "CP932" && (a === 0xed || a === 0xee))) continue;
      for (let b = 0x40; b < 256; b++) {
        const two = decodeText(Uint8Array.of(a, b), e);
        if (two !== null && [...two].length === 1 && !table.has(two)) table.set(two, [a, b]);
      }
    }
    // The rarer characters take three bytes.
    if (/^EUC-?JP$/.test(e)) {
      for (let a = 0xa1; a < 0xff; a++) {
        for (let b = 0xa1; b < 0xff; b++) {
          const c = decodeText(Uint8Array.of(0x8f, a, b), e);
          if (c !== null && !table.has(c)) table.set(c, [0x8f, a, b]);
        }
      }
    }
    if (decodeText(Uint8Array.of(65), e) === null) table = null;
    reverse.set(e, table);
  }
  if (!table) return null;
  const out: number[] = [];
  for (const c of s) {
    const b = table.get(c);
    if (!b) return null;
    out.push(...b);
  }
  return Uint8Array.from(out);
}

function encodeIso2022jp(s: string): Uint8Array | null {
  const out: number[] = [];
  let wide = false;
  for (const c of s) {
    if (c.charCodeAt(0) < 128) {
      if (wide) out.push(0x1b, 0x28, 0x42);
      wide = false;
      out.push(c.charCodeAt(0));
      continue;
    }
    const e = encodeText(c, "EUC-JP");
    if (!e || e.length !== 2) return null;
    if (!wide) out.push(0x1b, 0x24, 0x42);
    wide = true;
    out.push(e[0]! & 0x7f, e[1]! & 0x7f);
  }
  if (wide) out.push(0x1b, 0x28, 0x42);
  return Uint8Array.from(out);
}

/** Convert a byte string between encodings; null when that is impossible. */
export function reencode(s: BStr, from: string, to: string): BStr | null {
  const t = decodeText(unbin(s), from);
  if (t === null) return null;
  const b = encodeText(t, to);
  return b === null ? null : bin(b);
}

export function sameEncoding(a: string, b: string): boolean {
  const n = (x: string): string => x.toUpperCase().replace(/^UTF8$/, "UTF-8");
  return n(a) === n(b);
}

export interface SmudgeMeta {
  ref?: BStr;
  treeish?: string;
  blob?: string;
  /** The content is for a file of the work tree. */
  checkout?: boolean;
}

/** What conversions need from a repository; files outside of one can be converted too. */
export type ConverterHost = Pick<Repository, "ctx" | "config" | "workTree" | "gitDir"> & { odb: { hash(type: ObjectType, data: Uint8Array): Oid } };

/** Line endings as the attributes want them: `text` counts, or else the older `crlf`. */
function askedFor(a: ReadonlyMap<BStr, AttrValue>): { text: Plan["text"] | null; eol: Eol | null } {
  const e = a.get("eol");
  const eol = e === "lf" || e === "crlf" ? e : null;
  for (const v of [a.get("text"), a.get("crlf")]) {
    if (v === true) return { text: "text", eol };
    if (v === false) return { text: "binary", eol };
    if (v === "input") return { text: "text", eol: eol ?? "lf" };
    if (v === "auto") return { text: "auto", eol };
  }
  return { text: eol && "text", eol };
}

export class Converter {
  constructor(
    private readonly repo: ConverterHost,
    readonly attributes: Attributes,
  ) {}

  private get filters(): FilterPool {
    return FilterPool.of(this.repo.ctx, this.repo.workTree ?? this.repo.gitDir);
  }

  private plan(path: BStr): Plan {
    const { config } = this.repo;
    const a = this.attributes.all(path);
    const auto = config.entry("core.autocrlf");
    const autocrlf = auto && auto.value?.toLowerCase() === "input" ? "input" : config.bool("core.autocrlf", false);
    const coreEol = config.entry("core.eol")?.value?.toLowerCase();
    const asked = askedFor(a);
    const { eol } = asked;
    const kind = asked.text ?? (autocrlf === false ? "binary" : "auto");
    const out: Eol = eol ?? (autocrlf === "input" ? "lf" : autocrlf ? "crlf" : coreEol === "crlf" ? "crlf" : "lf");
    const enc = a.get("working-tree-encoding");
    let encoding: BStr | null = null;
    if (enc !== undefined && enc !== false && enc !== "") {
      if (enc === true) throw fatal("true/false are no valid working-tree-encodings");
      if (!sameEncoding(enc, "UTF-8")) encoding = enc;
    }
    const f = a.get("filter");
    return { text: kind, out, ident: a.get("ident") === true, encoding, filter: typeof f === "string" && f !== "" ? f : null };
  }

  /** Whether blob and file always have the same bytes. */
  isIdentity(path: BStr): boolean {
    const p = this.plan(path);
    return p.text === "binary" && !p.ident && !p.encoding && !this.driver(p);
  }

  private driver(p: Plan): { name: BStr; clean: BStr | null; smudge: BStr | null; process: BStr | null; required: boolean } | null {
    if (p.filter === null) return null;
    const { config } = this.repo;
    const k = `filter.${p.filter}`;
    const clean = config.get(`${k}.clean`);
    const smudge = config.get(`${k}.smudge`);
    const process = config.get(`${k}.process`);
    const required = config.bool(`${k}.required`, false);
    if (clean === null && smudge === null && process === null && !required) return null;
    return { name: p.filter, clean, smudge, process, required };
  }

  private runFilter(p: Plan, dir: "clean" | "smudge", path: BStr, data: Uint8Array, meta?: SmudgeMeta, late?: LateFiles): Uint8Array | null | "later" {
    const d = this.driver(p);
    if (!d) return null;
    // A checkout that has nothing else to work out does not see the need for a filter that is not there.
    if (meta?.checkout && p.text !== "auto" && !p.encoding && d.clean === null && d.smudge === null && d.process === null) return null;
    const { ctx } = this.repo;
    if (d.process === "") return this.settle(null, d.required, dir, path, d.name);
    if (d.process && ctx.canSpawn) {
      const r = this.viaProcess(d.process, dir, path, data, meta, late);
      if (r === "later") return r;
      if (r !== undefined) return this.settle(r, d.required, dir, path, d.name);
      if (!d[dir]) return this.settle(null, d.required, dir, path, d.name);
    }
    const cmd = d[dir];
    if (!cmd || !ctx.canSpawn) return this.settle(null, d.required, dir, path, d.name);
    const line = cmd.replace(/%([f%])/g, (_, c: string) => (c === "f" ? shQuote(path) : "%"));
    const r = ctx.run([line], { shell: true, stdin: data, cwd: this.repo.workTree ?? this.repo.gitDir });
    ctx.tellDeath(line, r);
    if (r.error) {
      ctx.cannotRun(line, r.error);
      ctx.error(`cannot fork to run external filter '${cmd}'`);
      ctx.error(`external filter '${cmd}' failed`);
      return this.settle(null, d.required, dir, path, d.name);
    }
    if (r.status !== 0) {
      ctx.error(`external filter '${cmd}' failed${r.status > 0 ? ` ${r.status}` : ""}`);
      ctx.error(`external filter '${cmd}' failed`);
      return this.settle(null, d.required, dir, path, d.name);
    }
    return r.stdout;
  }

  private settle(r: Uint8Array | null, required: boolean, dir: string, path: BStr, name: BStr): Uint8Array | null {
    if (r === null && required) throw fatal(`${path}: ${dir} filter ${dir === "clean" ? `'${name}'` : name} failed`);
    return r;
  }

  /** Undefined when the filter does not do this at all. */
  private viaProcess(cmd: BStr, dir: "clean" | "smudge", path: BStr, data: Uint8Array, meta?: SmudgeMeta, late?: LateFiles): Uint8Array | null | "later" | undefined {
    const f = this.filters.get(cmd);
    if (!f) return null;
    if (!f.caps.has(dir)) return undefined;
    try {
      const head = [`command=${dir}`, `pathname=${path}`];
      if (dir === "smudge" && meta) {
        if (meta.ref) head.push(`ref=${meta.ref}`);
        if (meta.treeish) head.push(`treeish=${meta.treeish}`);
        if (meta.blob) head.push(`blob=${meta.blob}`);
      }
      const canDelay = dir === "smudge" && late !== undefined && !late.collecting && f.caps.has("delay");
      if (canDelay) head.push("can-delay=1");
      f.send(head);
      f.sendContent(data);
      let status = f.status("");
      if (canDelay && status === "delayed") {
        late.add(cmd, path);
        return "later";
      }
      if (status !== "success") {
        if (status === "abort") f.caps.delete(dir);
        else if (status !== "error") throw new Error("unknown status");
        return null;
      }
      const out = f.content();
      status = f.status(status);
      if (status !== "success") {
        if (status === "abort") f.caps.delete(dir);
        return null;
      }
      return out;
    } catch {
      this.filters.discard(f);
      return null;
    }
  }

  /** Delayed files a filter has ready by now; null when it does not answer. */
  readyFiles(cmd: BStr): BStr[] | null {
    const f = this.filters.get(cmd);
    if (!f) return null;
    try {
      f.send(["command=list_available_blobs"]);
      const paths = f.lines().filter((l) => l.startsWith("pathname=")).map((l) => l.slice(9));
      return f.status("") === "success" ? paths : null;
    } catch {
      this.filters.discard(f);
      return null;
    }
  }

  /**
   * File content to blob content. `check` enables the safecrlf checks of
   * `git add` and makes text that does not fit its encoding fatal; "warn"
   * does no more than warn about line endings.
   */
  toGit(path: BStr, data: Uint8Array, opts: { check?: boolean | "warn"; indexHasCrlf?: () => boolean; keepCrlf?: boolean } = {}): Uint8Array {
    const p = this.plan(path);
    const f = this.runFilter(p, "clean", path, data);
    if (f && f !== "later") data = f;
    if (p.encoding) data = this.encodeToGit(path, data, p.encoding, opts.check === true);
    if (!opts.keepCrlf) data = this.crlfToGit(path, data, p, opts);
    if (p.ident) data = this.identToGit(data);
    return data;
  }

  private encodeToGit(path: BStr, data: Uint8Array, enc: BStr, strict: boolean): Uint8Array {
    if (data.length === 0) return data;
    const e = normalizeEncoding(enc);
    const { ctx } = this.repo;
    const problem = (msg: string, advice?: string): void => {
      if (advice) ctx.hint(advice);
      if (strict) throw fatal(msg);
      ctx.error(msg);
    };
    const m = /^UTF-(16|32)(BE|LE)?$/.exec(e);
    if (m) {
      const [be, le] = BOMS[`UTF-${m[1]}`]!;
      const has = starts(data, be) || starts(data, le);
      if (m[2] && has) {
        problem(`BOM is prohibited in '${path}' if encoded as ${enc}`, `The file '${path}' contains a byte order mark (BOM). Please use UTF-${m[1]} as working-tree-encoding.`);
        return data;
      }
      if (!m[2] && !has) {
        problem(`BOM is required in '${path}' if encoded as ${enc}`, `The file '${path}' is missing a byte order mark (BOM). Please use UTF-${m[1]}BE or UTF-${m[1]}LE (depending on the byte order) as working-tree-encoding.`);
        return data;
      }
    }
    const t = decodeText(data, enc);
    if (t === null) {
      problem(`failed to encode '${path}' from ${enc} to UTF-8`);
      return data;
    }
    if (strict && this.checksRoundTrip(e)) {
      ctx.trace.log("", `Checking roundtrip encoding for ${enc}...`, "convert.ts:1");
      const back = encodeText(t, enc);
      if (back === null || !bytesEqual(back, data)) throw fatal(`encoding '${path}' from ${enc} to UTF-8 and back is not the same`);
    }
    return new TextEncoder().encode(t);
  }
  private checksRoundTrip(encoding: string): boolean {
    const list = this.repo.config.get("core.checkroundtripencoding") ?? "SHIFT-JIS";
    return list.split(/[, \t\n]+/).some((e) => e !== "" && normalizeEncoding(e) === encoding);
  }

  private crlfToGit(path: BStr, data: Uint8Array, p: Plan, opts: { check?: boolean | "warn"; indexHasCrlf?: () => boolean }): Uint8Array {
    if (p.text === "binary" || data.length === 0) return data;
    if (!opts.check && data.indexOf(13) < 0) return data;
    const s = gather(data);
    let convert = s.crlf > 0;
    if (p.text === "auto") {
      if (looksBinary(s)) return data;
      // Files committed with CRLF stay that way until normalised on purpose.
      if (convert && opts.indexHasCrlf?.()) convert = false;
    }
    if (opts.check) this.safeCrlf(path, s, convert, p, opts.check === true);
    return convert ? dropCr(data) : data;
  }

  private safeCrlf(path: BStr, s: Stats, convert: boolean, p: Plan, strict: boolean): void {
    const v = this.repo.config.get("core.safecrlf")?.toLowerCase();
    const mode = v === undefined || v === "warn" ? "warn" : !this.repo.config.bool("core.safecrlf") ? "off" : strict ? "fail" : "warn";
    if (mode === "off") return;
    // Play the round trip: what would the file look like after the next checkout?
    let crlf = s.crlf;
    let lf = s.loneLf;
    if (convert) {
      lf += crlf;
      crlf = 0;
    }
    if (p.out === "crlf" && (p.text === "text" || (crlf === 0 && s.loneCr === 0))) {
      crlf += lf;
      lf = 0;
    }
    const { ctx } = this.repo;
    if (s.crlf > 0 && crlf === 0) {
      if (mode === "fail") throw fatal(`CRLF would be replaced by LF in ${path}`);
      ctx.warning(`in the working copy of '${path}', CRLF will be replaced by LF the next time Git touches it`);
    } else if (s.loneLf > 0 && lf === 0) {
      if (mode === "fail") throw fatal(`LF would be replaced by CRLF in ${path}`);
      ctx.warning(`in the working copy of '${path}', LF will be replaced by CRLF the next time Git touches it`);
    }
  }

  private identToGit(data: Uint8Array): Uint8Array {
    const s = bin(data);
    if (!s.includes("$Id")) return data;
    return unbin(s.replace(/\$Id:[^$\n]*\$/g, "$$Id$$"));
  }

  /** Blob content to file content; null when the filter hands it in later. */
  toWorktree(path: BStr, data: Uint8Array, meta?: SmudgeMeta): Uint8Array;
  toWorktree(path: BStr, data: Uint8Array, meta: SmudgeMeta | undefined, late: LateFiles | undefined): Uint8Array | null;
  toWorktree(path: BStr, data: Uint8Array, meta?: SmudgeMeta, late?: LateFiles): Uint8Array | null {
    const p = this.plan(path);
    data = late?.collecting ? new Uint8Array(0) : this.apply(path, data, p);
    const r = this.runFilter(p, "smudge", path, data, meta, late);
    return r === "later" ? null : (r ?? data);
  }

  /** What to do with a file that no filter program has to see, else null. */
  planWithoutFilter(path: BStr): Plan | null {
    const p = this.plan(path);
    return this.driver(p) ? null : p;
  }

  /** Everything but the filter program. */
  apply(path: BStr, data: Uint8Array, p: Plan): Uint8Array {
    if (p.ident) data = this.identToWorktree(data);
    data = this.crlfToWorktree(data, p);
    if (p.encoding && data.length) {
      const t = decodeText(data, "UTF-8");
      const e = t === null ? null : encodeText(t, p.encoding);
      if (e === null) this.repo.ctx.error(`failed to encode '${path}' from UTF-8 to ${p.encoding}`);
      else data = e;
    }
    return data;
  }

  private crlfToWorktree(data: Uint8Array, p: Plan): Uint8Array {
    if (p.text === "binary" || p.out !== "crlf" || data.length === 0) return data;
    const s = gather(data);
    if (s.loneLf === 0) return data;
    if (p.text === "auto" && (s.loneCr > 0 || s.crlf > 0 || looksBinary(s))) return data;
    return addCr(data, s.loneLf);
  }

  private identToWorktree(data: Uint8Array): Uint8Array {
    const s = bin(data);
    if (!s.includes("$Id")) return data;
    let id: string | null = null;
    return unbin(
      s.replace(/\$Id(?::([^$\n]*))?\$/g, (all, body: string | undefined) => {
        if (body !== undefined) {
          // Leave ids of other version control systems alone: "$Id: file 1.2 $".
          const inner = body.trim();
          if (inner.includes(" ")) return all;
        }
        id ??= this.repo.odb.hash("blob", data);
        return `$Id: ${id} $`;
      }),
    );
  }

  /** For `git ls-files --eol`. */
  static eolInfo(data: Uint8Array): string {
    const s = gather(data);
    if (looksBinary(s)) return "-text";
    if (s.crlf > 0) return s.loneLf > 0 ? "mixed" : "crlf";
    return s.loneLf > 0 ? "lf" : "none";
  }
  eolAttr(path: BStr): string {
    this.plan(path);
    const { text, eol } = askedFor(this.attributes.all(path));
    if (text === null || text === "binary") return text === null ? "" : "-text";
    return (text === "auto" ? "text=auto" : "text") + (eol ? ` eol=${eol}` : "");
  }
}

export { fromHex };
