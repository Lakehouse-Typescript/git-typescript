import { isNullOid, type Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { terminalColumns } from "../util/column.js";
import { fatal } from "../util/errors.js";
import { displayWidth } from "../util/width.js";
import { prettyRef } from "./push-report.js";
import type { FetchTarget } from "./ref-map.js";
import { anonymizeUrl } from "./url.js";

export type FetchFlag = " " | "+" | "-" | "t" | "*" | "!" | "=";

/** What became of one ref. */
export interface FetchRow {
  flag: FetchFlag;
  summary: BStr;
  from: BStr;
  /** null when the ref only goes to FETCH_HEAD. */
  to: BStr | null;
  note?: BStr | undefined;
  old: Oid;
  new: Oid;
  width?: ColumnWidths;
}

/** How wide to make summaries and names. */
export interface ColumnWidths {
  summary: number;
  from: number;
}

export type FetchFormat = "full" | "compact" | "porcelain";

export function fetchFormat(repo: Repository, porcelain: boolean): FetchFormat {
  if (porcelain) return "porcelain";
  const v = repo.config.get("fetch.output");
  if (v === null) return "full";
  if (/^full$/i.test(v)) return "full";
  if (/^compact$/i.test(v)) return "compact";
  throw fatal(`invalid value for 'fetch.output': '${v}'`, "CONFIG_INVALID");
}

/** An address as people see it: without secrets and without the usual ending. */
export function displayUrl(url: BStr): BStr {
  const s = anonymizeUrl(url).replace(/\/+$/, "");
  return s.endsWith(".git") && s.length > 5 ? s.slice(0, -4) : s;
}

const WIDTH = 10;

/** The table of refs that a fetch changes. It is held back until everything is done. */
export class FetchTable {
  private headed = false;
  private text = "";

  constructor(
    private readonly repo: Repository,
    private readonly url: BStr,
    private readonly o: { format: FetchFormat; verbosity: number; writeHead: boolean },
  ) {}

  get shown(): boolean {
    return this.o.verbosity >= 0;
  }

  /** Columns as wide as these need them. After a refusal nothing is lined up behind the summaries. */
  fit(targets: readonly FetchTarget[], ok: boolean): ColumnWidths {
    const { repo, o } = this;
    const out = { summary: 0, from: WIDTH };
    if (!this.shown || o.format === "porcelain") return out;
    const room = terminalColumns(repo.ctx);
    const names = revisions(repo);
    let id = 0;
    for (const t of targets) {
      const old = t.dst === null ? null : repo.refs.oid(t.dst);
      for (const x of [old, t.oid]) if (x !== null) id = Math.max(id, names.abbrev(x).length);
      if (t.dst === null || (old === t.oid && o.verbosity < 1)) continue;
      const from = displayWidth(prettyRef(t.name));
      const to = o.format === "compact" ? from : displayWidth(prettyRef(t.dst));
      // Names that leave no room for the rest of the line stick out instead.
      if (from + to + 25 < room) out.from = Math.max(out.from, from);
    }
    if (ok) out.summary = 2 * id + 3;
    return out;
  }

  /** Print what has come together. */
  flush(): void {
    const { ctx } = this.repo;
    const { text } = this;
    this.text = "";
    if (text === "") return;
    if (this.o.format === "porcelain") ctx.out(text);
    else ctx.err(text);
  }

  row(r: FetchRow): void {
    if (!this.shown || (r.flag === "=" && this.o.verbosity < 1) || (r.to === null && !this.o.writeHead)) return;
    if (this.o.format === "porcelain") {
      this.text += `${r.flag} ${r.old} ${r.new} ${r.to ?? "FETCH_HEAD"}\n`;
      return;
    }
    this.head();
    let from = prettyRef(r.from);
    let to = r.to === null ? "FETCH_HEAD" : prettyRef(r.to);
    if (this.o.format === "compact" && r.to !== null) [from, to] = shorten(from, to);
    const pad = " ".repeat(Math.max(0, (r.width?.from ?? WIDTH) - displayWidth(from)));
    this.text += ` ${r.flag} ${r.summary.padEnd(r.width?.summary ?? 0)} ${from}${pad} -> ${to}${r.note === undefined ? "" : `  (${r.note})`}\n`;
  }

  deleted(name: BStr, old: Oid): void {
    if (!this.shown) return;
    if (this.o.format === "porcelain") {
      this.text += `- ${old} ${this.repo.algo.nullOid} ${name}\n`;
      return;
    }
    this.head();
    const width = 2 * Math.max(7, isNullOid(old) ? 0 : revisions(this.repo).abbrev(old).length) + 3;
    this.text += ` - ${"[deleted]".padEnd(width)} ${"(none)".padEnd(WIDTH)} -> ${prettyRef(name)}\n`;
  }

  /** Something more about the row before. */
  note(text: BStr): void {
    if (this.shown && this.o.format !== "porcelain") this.text += `   ${text}\n`;
  }

  private head(): void {
    if (this.headed) return;
    this.headed = true;
    this.text += `From ${displayUrl(this.url)}\n`;
  }
}

/** Put "*" where one name repeats the other. */
function shorten(from: BStr, to: BStr): [BStr, BStr] {
  const i = whole(to, from);
  if (i >= 0) return [from, to.slice(0, i) + "*" + to.slice(i + from.length)];
  const j = whole(from, to);
  if (j >= 0) return [from.slice(0, j) + "*" + from.slice(j + to.length), to];
  return [from, to];
}

/** Where `part` stands in `name` as complete components: at the end, or else in the first place that has it. */
function whole(name: BStr, part: BStr): number {
  const last = name.endsWith(part);
  const i = last ? name.length - part.length : name.indexOf(part);
  if (i < 0 || (i > 0 && name[i - 1] !== "/")) return -1;
  return last || name[i + part.length] === "/" ? i : -1;
}
