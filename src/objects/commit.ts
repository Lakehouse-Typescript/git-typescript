import { bin, trimBytes, trimEndBytes, unbin, type BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { HashAlgo, ObjectType, Oid } from "./hash.js";
import { isObjectType } from "./hash.js";

export interface CommitData {
  tree: Oid;
  parents: Oid[];
  /** Raw "Name <email> time zone" lines. */
  author: BStr;
  committer: BStr;
  encoding: BStr | null;
  gpgsig: BStr | null;
  /** Other headers in order, such as mergetag, with folded lines joined by "\n". */
  extra: { key: BStr; value: BStr }[];
  /** Everything after the blank line. */
  message: BStr;
}

/** Split "key value" headers with continuation lines; returns where the body starts. */
export function parseHeaders(s: BStr): { headers: { key: BStr; value: BStr }[]; body: number } {
  const headers: { key: BStr; value: BStr }[] = [];
  let at = 0;
  while (at < s.length) {
    let nl = s.indexOf("\n", at);
    if (nl < 0) nl = s.length;
    if (nl === at) return { headers, body: at + 1 };
    const line = s.slice(at, nl);
    if (line[0] === " " && headers.length) {
      headers[headers.length - 1]!.value += "\n" + line.slice(1);
    } else {
      const sp = line.indexOf(" ");
      headers.push(sp < 0 ? { key: line, value: "" } : { key: line.slice(0, sp), value: line.slice(sp + 1) });
    }
    at = nl + 1;
  }
  return { headers, body: s.length };
}

const SIG_KEYS = new Set(["gpgsig", "gpgsig-sha256"]);

export function parseCommit(data: Uint8Array, oid: Oid = ""): CommitData {
  const s = bin(data);
  const { headers, body } = parseHeaders(s);
  const c: CommitData = { tree: "", parents: [], author: "", committer: "", encoding: null, gpgsig: null, extra: [], message: s.slice(body) };
  for (const h of headers) {
    switch (h.key) {
      case "tree": if (!c.tree) c.tree = h.value; else c.extra.push(h); break;
      case "parent": c.parents.push(h.value); break;
      case "author": c.author = h.value; break;
      case "committer": c.committer = h.value; break;
      case "encoding": c.encoding = h.value; break;
      default:
        if (h.key === "gpgsig") c.gpgsig = h.value;
        c.extra.push(h);
    }
  }
  if (!/^[0-9a-f]{40,64}$/.test(c.tree)) throw new GitError("OBJECT_CORRUPT", `bogus commit object ${oid}`);
  return c;
}

/** The part of a commit that history walks need, without building the rest. */
export function parseCommitLinks(data: Uint8Array, algo: HashAlgo, oid: Oid): { tree: Oid; parents: Oid[]; date: number } {
  const hex = algo.hexsz;
  // The header is almost always within the first few hundred bytes.
  let s = bin(data, 0, Math.min(data.length, 1024));
  if (!s.startsWith("tree ") || s[5 + hex] !== "\n" || s.length === 6 + hex) throw new GitError("OBJECT_CORRUPT", `bogus commit object ${oid}`);
  const tree = s.slice(5, 5 + hex);
  const parents: Oid[] = [];
  let at = 6 + hex;
  if (s.startsWith("parent ", at) && data.length > 1024) s = bin(data);
  while (s.startsWith("parent ", at)) {
    if (s[at + 7 + hex] !== "\n") throw new GitError("OBJECT_CORRUPT", `bad parents in commit ${oid}`);
    parents.push(s.slice(at + 7, at + 7 + hex));
    at += 8 + hex;
  }
  let date = 0;
  if (s.startsWith("author ", at)) {
    let nl = s.indexOf("\n", at);
    if (nl < 0 && s.length < data.length) {
      s = bin(data);
      nl = s.indexOf("\n", at);
    }
    if (nl > 0 && s.length < data.length && s.indexOf("\n", nl + 1) < 0) s = bin(data);
    if (nl > 0 && s.startsWith("committer ", nl + 1)) {
      const end = s.indexOf("\n", nl + 1);
      const line = s.slice(nl + 1, end < 0 ? undefined : end);
      const m = /^ *(\d+)/.exec(line.slice(line.lastIndexOf(">") + 1));
      if (m) date = Number(m[1]);
    }
  }
  return { tree, parents, date };
}

const foldHeader = (key: BStr, value: BStr): BStr => `${key} ${value.replace(/\n/g, "\n ")}\n`;

export function encodeCommit(c: {
  tree: Oid;
  parents: readonly Oid[];
  author: BStr;
  committer: BStr;
  encoding?: BStr | null;
  extra?: readonly { key: BStr; value: BStr }[];
  message: BStr;
}): Uint8Array {
  let s = `tree ${c.tree}\n`;
  for (const p of c.parents) s += `parent ${p}\n`;
  s += `author ${c.author}\ncommitter ${c.committer}\n`;
  if (c.encoding) s += `encoding ${c.encoding}\n`;
  for (const h of c.extra ?? []) s += foldHeader(h.key, h.value);
  return unbin(`${s}\n${c.message}`);
}

export interface TagData {
  object: Oid;
  type: ObjectType;
  tag: BStr;
  /** Missing in very old tags. */
  tagger: BStr | null;
  message: BStr;
}

export function parseTag(data: Uint8Array, oid: Oid = ""): TagData {
  const s = bin(data);
  const { headers, body } = parseHeaders(s);
  const get = (k: string): BStr | null => headers.find((h) => h.key === k)?.value ?? null;
  const object = get("object");
  const type = get("type");
  if (!object || !type || !isObjectType(type)) throw new GitError("OBJECT_CORRUPT", `bad tag object ${oid}`);
  return { object, type, tag: get("tag") ?? "", tagger: get("tagger"), message: s.slice(body) };
}

/** Subject (first paragraph on one line) and body of a commit or tag message. */
export function splitMessage(message: BStr): { subject: BStr; body: BStr } {
  let at = 0;
  const lineEnd = (i: number): number => {
    const n = message.indexOf("\n", i);
    return n < 0 ? message.length : n;
  };
  while (at < message.length && trimBytes(message.slice(at, lineEnd(at))) === "") at = lineEnd(at) + 1;
  const parts: BStr[] = [];
  while (at < message.length) {
    const e = lineEnd(at);
    const l = message.slice(at, e);
    if (trimBytes(l) === "") break;
    parts.push(trimEndBytes(l));
    at = e + 1;
  }
  while (at < message.length && trimBytes(message.slice(at, lineEnd(at))) === "") at = lineEnd(at) + 1;
  return { subject: parts.join(" "), body: message.slice(Math.min(at, message.length)) };
}

export { SIG_KEYS };
