import type { Context } from "../context.js";
import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { formatDate } from "../util/date.js";
import type { Branch, Branches } from "./branches.js";
import type { Marks } from "./marks.js";
import type { ObjectSink, Tally } from "./sink.js";

const RULE = `${"-".repeat(69)}\n`;
/** Room for objects is counted in blocks. */
const BLOCK = 5000;
const OBJECT_BYTES = 72;
const POOL_KIB = 2048;

/** What was imported, in the form that --stats prints. */
export function statistics(sink: ObjectSink, branches: Branches, marks: Marks, names: number): string {
  const { tally: t } = sink;
  const num = (n: number): string => String(n).padStart(10);
  const all = Object.values(t);
  const total = all.reduce((n, x) => n + x.count, 0);
  const again = all.reduce((n, x) => n + x.duplicates, 0);
  const room = Math.max(1, Math.ceil(total / BLOCK)) * BLOCK;
  const kind = (label: string, x: Tally): string =>
    `      ${label}:   ${num(x.count)} (${num(x.duplicates)} duplicates ${num(x.deltas)} deltas of ${num(x.attempts)} attempts)\n`;
  const objects = Math.floor((room * OBJECT_BYTES) / 1024);
  return [
    "fast-import statistics:\n", RULE,
    `Alloc'd objects: ${num(room)}\n`,
    `Total objects:   ${num(total)} (${num(again)} duplicates                  )\n`,
    kind("blobs  ", t.blob), kind("trees  ", t.tree), kind("commits", t.commit), kind("tags   ", t.tag),
    `Total branches:  ${num(branches.size)} (${num(branches.loads)} loads     )\n`,
    `      marks:     ${num(marks.capacity)} (${num(marks.size)} unique    )\n`,
    `      atoms:     ${num(names)}\n`,
    `Memory total:    ${num(POOL_KIB + objects)} KiB\n`,
    `       pools:    ${num(POOL_KIB)} KiB\n`,
    `     objects:    ${num(objects)} KiB\n`,
    RULE,
    ...["getpagesize()            = ", "core.packedGitWindowSize = ", "core.packedGitLimit      = ", "pack_used_ctr            = ", "pack_mmap_calls          = "].map(
      (what, i) => `pack_report: ${what}${num(i === 0 ? 4096 : 0)}\n`,
    ),
    ...["pack_open_windows        = ", "pack_mapped              = "].map((what) => `pack_report: ${what}${num(0)} / ${num(0)}\n`),
    RULE, "\n",
  ].join("");
}

export interface CrashFacts {
  message: BStr;
  recent: readonly BStr[];
  branches: Branches;
  tags: readonly { name: BStr; oid: Oid }[];
  marks: Marks;
  /** File that has the marks, when there is one. */
  exportedTo: BStr | null;
  nullOid: Oid;
}

const title = (s: string): string => `\n${s}\n${"-".repeat(s.length)}\n`;

function branchLines(b: Branch, active: boolean, nullOid: Oid): BStr {
  const { files } = b;
  const now = !files ? b.tree : files.root.dirty ? null : files.root.oid;
  return [
    `${b.name}:`,
    `  status      :${active ? " active" : ""}${files ? " loaded" : ""}${now === null ? " dirty" : ""}`,
    `  tip commit  : ${b.commit ?? nullOid}`,
    `  old tree    : ${b.tree ?? nullOid}`,
    `  cur tree    : ${now ?? nullOid}`,
    `  commit clock: ${b.clock}`,
    `  last pack   : ${b.pack ?? ""}`,
  ].join("\n") + "\n\n";
}

/** Text for the file that helps to find out what went wrong. */
export function crashReport(ctx: Context, f: CrashFacts): BStr {
  const now = ctx.clock.now();
  const when = formatDate({ time: now, tz: ctx.clock.offset(now) }, { type: "iso", local: false }, ctx.clock);
  const { active } = f.branches;
  const last = f.recent.length - 1;
  return [
    "fast-import crash report:\n",
    `    fast-import process: ${ctx.platform.pid()}\n`,
    `    at ${when}\n\n`,
    `fatal: ${f.message}\n`,
    title("Most Recent Commands Before Crash"),
    ...f.recent.map((l, i) => `${i === last ? "*" : " "} ${l}\n`),
    title("Active Branch LRU"),
    `    active_branches = ${active.length} cur, ${f.branches.limit()} max\n\n`,
    "  pos  clock name\n",
    `  ${"~".repeat(45)}\n`,
    ...active.map((b, i) => `  ${String(i + 1).padStart(2)}) ${String(b.clock).padStart(6)} ${b.name}\n`),
    title("Inactive Branches"),
    ...[...f.branches].map((b) => branchLines(b, active.includes(b), f.nullOid)),
    ...(f.tags.length ? [title("Annotated Tags"), ...f.tags.map((t) => `${t.oid} ${t.name}\n`)] : []),
    title("Marks"),
    f.exportedTo !== null ? `  exported to ${f.exportedTo}\n` : f.marks.text(),
    `\n${"-".repeat(19)}\nEND OF CRASH REPORT\n`,
  ].join("");
}
