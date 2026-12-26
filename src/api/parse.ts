import { fromText, toText } from "../util/bytes.js";
import { unquoteC } from "../util/quote.js";
import type { ChangeKind, Commit, ConflictKind, DiffHunk, FileDiff, GrepMatch, Signature, Status, StatusEntry } from "./types.js";

/** Readers for git's machine-friendly output formats. */

const KINDS: Record<string, ChangeKind> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "copied", T: "type-changed", U: "unmerged" };
const CONFLICTS: Record<string, ConflictKind> = { DD: "both-deleted", AU: "added-by-us", UD: "deleted-by-them", UA: "added-by-them", DU: "deleted-by-us", AA: "both-added", UU: "both-modified" };

export const isNull = (oid: string): boolean => /^0+$/.test(oid);

/** Git quotes individual bytes, including the bytes of a UTF-8 character. */
export function parsePath(name: string): string {
  if (!name.startsWith('"')) return name;
  const quoted = unquoteC(fromText(name));
  return quoted ? toText(quoted.value) : name;
}

/** With grep -z only the matched text ends at a newline. Paths can contain newlines. */
export function parseGrep(output: string, revision?: string): GrepMatch[] {
  const hits: GrepMatch[] = [];
  const prefix = revision === undefined ? "" : revision + ":";
  for (const [, name, line, column, text] of output.matchAll(/([^\0]+)\0(\d+)\0(\d+)\0([^\n]*)\n/gy)) {
    const path = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    const hit: GrepMatch = { path, line: Number(line), column: Number(column), text };
    if (revision !== undefined) hit.revision = revision;
    hits.push(hit);
  }
  return hits;
}

export function parseStatus(text: string): Status {
  const s: Status = { branch: null, head: null, upstream: null, ahead: 0, behind: 0, upstreamGone: false, stashes: 0, entries: [], untracked: [], ignored: [], clean: true };
  const f = text.split("\0");
  for (let i = 0; i < f.length; i++) {
    const l = f[i]!;
    if (l.startsWith("# ")) {
      const [key, ...rest] = l.slice(2).split(" ");
      const v = rest.join(" ");
      if (key === "branch.oid") s.head = v === "(initial)" ? null : v;
      else if (key === "branch.head") s.branch = v === "(detached)" ? null : v;
      // Nothing to compare with follows for one that is gone.
      else if (key === "branch.upstream") [s.upstream, s.upstreamGone] = [v, true];
      else if (key === "branch.ab") [s.upstreamGone, s.ahead, s.behind] = [false, ...v.split(" ").map((n) => Math.abs(Number(n)))] as [boolean, number, number];
      else if (key === "stash") s.stashes = Number(v);
    } else if (l.startsWith("? ")) s.untracked.push(l.slice(2));
    else if (l.startsWith("! ")) s.ignored.push(l.slice(2));
    else if (/^[12u] /.test(l)) {
      const type = l[0]!;
      const skip = type === "1" ? 8 : type === "2" ? 9 : 10;
      const parts = l.split(" ");
      const xy = parts[1]!;
      const sub = parts[2]!;
      const e: StatusEntry = {
        path: parts.slice(skip).join(" "),
        staged: type === "u" ? null : (KINDS[xy[0]!] ?? null),
        unstaged: type === "u" ? null : (KINDS[xy[1]!] ?? null),
        conflict: type === "u" ? (CONFLICTS[xy] ?? "both-modified") : null,
      };
      if (type === "2") e.from = f[++i]!;
      if (sub[0] === "S") e.submodule = { commitChanged: sub[1] === "C", modified: sub[2] === "M", untracked: sub[3] === "U" };
      s.entries.push(e);
    }
  }
  s.clean = s.entries.length === 0 && s.untracked.length === 0;
  return s;
}

/** Fields for `parseCommits`, one record per commit. */
export const RECORD_END = "\0\x01";
export const COMMIT_FORMAT = ["%H", "%T", "%P", "%an", "%ae", "%ad", "%cn", "%ce", "%cd", "%D", "%B"].join("%x00") + "%x00%x01";

export function parseSignature(name: string, email: string, raw: string): Signature {
  const [time, tz = "+0000"] = raw.split(" ");
  const sign = tz.startsWith("-") ? -1 : 1;
  return { name, email, date: new Date(Number(time) * 1000), timezoneOffset: sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5))) };
}

export function parseCommits(text: string): Commit[] {
  const out: Commit[] = [];
  for (const record of text.split(RECORD_END)) {
    const f = record.replace(/^\n/, "").split("\0");
    if (f.length < 11) continue;
    const message = f.slice(10).join("\0").replace(/\n$/, "");
    const gap = message.search(/\n[ \t]*\n/);
    const head = gap < 0 ? message : message.slice(0, gap);
    out.push({
      oid: f[0]!,
      tree: f[1]!,
      parents: f[2] ? f[2].split(" ") : [],
      author: parseSignature(f[3]!, f[4]!, f[5]!),
      committer: parseSignature(f[6]!, f[7]!, f[8]!),
      refs: f[9]!
        .split(", ")
        .flatMap((r) => r.split(" -> "))
        .map((r) => r.replace(/^tag: /, ""))
        .filter((r) => r !== "" && r !== "HEAD"),
      subject: head.trim().replace(/\s*\n\s*/g, " "),
      body: gap < 0 ? "" : message.slice(gap).replace(/^\s*\n/, "").replace(/\s+$/, ""),
      message,
    });
  }
  return out;
}

/** Reads what `--raw -z --patch` prints with full ids: records, an empty one, then the patch. */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  const raw: string[] = [];
  let at = 0;
  const next = (): string => {
    const end = text.indexOf("\0", at);
    const field = text.slice(at, end);
    at = end + 1;
    return field;
  };
  while (text[at] === ":") {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/.exec(next())!;
    const letter = m[5]!;
    const kind = KINDS[letter] ?? "modified";
    const two = letter === "R" || letter === "C";
    const first = next();
    const second = two ? next() : first;
    raw.push(letter);
    files.push({
      kind,
      oldPath: kind === "added" ? null : first,
      newPath: kind === "deleted" ? null : second,
      oldMode: parseInt(m[1]!, 8),
      newMode: parseInt(m[2]!, 8),
      oldOid: isNull(m[3]!) ? null : m[3]!,
      newOid: isNull(m[4]!) ? null : m[4]!,
      similarity: two ? Number(m[6]) : null,
      binary: false,
      added: 0,
      deleted: 0,
      hunks: [],
    });
  }
  const sections = splitPatch(text.slice(at + 1));
  let section = 0;
  for (const file of files) {
    // One raw T record has two patches, deleting the old type and adding the new one.
    const count = file.kind === "type-changed" ? 2 : 1;
    for (let i = 0; i < count && section < sections.length; i++) readSection(file, sections[section++]!);
  }
  // A file in conflict comes twice: once to say so, and once with its changes.
  return files.flatMap((f, i) => {
    if (i > 0 && raw[i - 1] === "U" && files[i - 1]!.newPath === (f.newPath ?? f.oldPath)) return [];
    const after = files[i + 1];
    const same = raw[i] === "U" && after !== undefined && (after.newPath ?? after.oldPath) === f.newPath;
    return [same ? { ...after, kind: "unmerged", oldPath: f.oldPath, newPath: f.newPath } : f];
  });
}

/** One entry per file header. Content lines always start with " ", "+", "-" or "\\", so headers stand out. */
function splitPatch(patch: string): string[][] {
  const out: string[][] = [];
  for (const l of patch.split("\n")) {
    if (/^(diff --git |\* Unmerged path )/.test(l)) out.push([]);
    out[out.length - 1]?.push(l);
  }
  return out;
}

function readSection(file: FileDiff, lines: string[]): void {
  let hunk: DiffHunk | null = null;
  let o = 0;
  let n = 0;
  for (const l of lines) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(l);
    if (h) {
      hunk = { oldStart: Number(h[1]), oldLines: Number(h[2] ?? 1), newStart: Number(h[3]), newLines: Number(h[4] ?? 1), heading: h[5]!, lines: [] };
      file.hunks.push(hunk);
      o = hunk.oldStart;
      n = hunk.newStart;
      continue;
    }
    if (!hunk) {
      if (/^(Binary files |GIT binary patch)/.test(l)) file.binary = true;
      continue;
    }
    const c = l[0];
    const text = l.slice(1);
    if (c === "+") {
      hunk.lines.push({ kind: "added", text, oldLine: null, newLine: n++ });
      file.added++;
    } else if (c === "-") {
      hunk.lines.push({ kind: "deleted", text, oldLine: o++, newLine: null });
      file.deleted++;
    } else if (c === " ") hunk.lines.push({ kind: "context", text, oldLine: o++, newLine: n++ });
    else if (c === "\\") {
      const last = hunk.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
    }
  }
}
