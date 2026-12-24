import type { Repository } from "../repository.js";
import { badVariable, entryInt, parseBool } from "../config/config.js";
import { commentLines, commentPrefix, stripSpace } from "../commit/message.js";
import { checkSignature, splitTagSignature } from "../commit/signature.js";
import type { Oid } from "../objects/hash.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import { reduceHeads, walkCommits } from "./graph.js";
import { PrettyPrinter } from "./pretty.js";

/** The message a merge commit gets when the user gives none. */

export const DEFAULT_LOG_ENTRIES = 20;

export interface MergeMessageOptions {
  /** The user's own text, instead of "Merge branch ...". */
  message: BStr | null;
  /** Commits to list for every merged head; none unless above 0. */
  log: number;
  /** Name the people behind the listed commits, in comments. */
  credits?: boolean;
  /** Name to use instead of the current branch. */
  into?: BStr | null;
}

/** One line of FETCH_HEAD that is to be merged. */
interface Head {
  /** The object as named, which can be a tag. */
  named: Oid;
  commit: Oid;
  /** How the title of a log section and of a tag calls it. */
  name: BStr;
  /** Local branch, whose description can be shown. */
  branch: BStr | null;
}

type Kind = "head" | "branch" | "remote" | "tag" | "commit";
const KINDS: readonly [Exclude<Kind, "head">, one: string, many: string][] = [
  ["branch", "branch ", "branches "],
  ["remote", "remote-tracking branch ", "remote-tracking branches "],
  ["tag", "tag ", "tags "],
  ["commit", "commit ", "commits "],
];

interface Origin {
  from: BStr;
  names: Record<Kind, BStr[]>;
}

/** merge.log and its old name merge.summary: how many commits to list. The later one counts. */
export function logEntries(repo: Repository): number {
  let n = 0;
  for (const e of repo.config.entries) {
    if (e.key !== "merge.log" && e.key !== "merge.summary") continue;
    const on = e.value === null ? true : /^[-+]?\d/.test(e.value) ? null : parseBool(e.value);
    n = on === null ? entryInt(e) : on ? DEFAULT_LOG_ENTRIES : 0;
    if (n < 0) {
      repo.ctx.error(`${e.key}: negative length ${e.value}`);
      throw badVariable(e);
    }
  }
  return n;
}

/** Names in an English list. */
function enumerate(one: string, many: string, names: readonly BStr[]): BStr {
  if (names.length === 1) return one + names[0]!;
  return `${many}${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

/** The message for merging what `list` names, lines in the format of FETCH_HEAD. */
export function mergeMessage(repo: Repository, list: BStr, o: MergeMessageOptions): BStr {
  const head = repo.head();
  if (head === null) throw fatal("No current branch");
  const lines = list.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const oids = new Set<Oid>();
  const wanted = lines.map((line, i) => {
    const hex = line.slice(0, repo.algo.hexsz);
    if (!/^[0-9a-f]+$/.test(hex) || hex.length < repo.algo.hexsz) return { line, i, named: null, commit: null };
    const commit = repo.odb.has(hex) ? repo.peelTo(hex, "commit") : null;
    if (commit !== null && line[repo.algo.hexsz] === "\t" && line[repo.algo.hexsz + 1] === "\t") oids.add(commit);
    return { line, i, named: hex, commit };
  });
  const useful = new Set(reduceHeads(repo, [head, ...oids]));

  const origins: Origin[] = [];
  const heads: Head[] = [];
  for (const { line, i, named, commit } of wanted) {
    const bad = fatal(`error in line ${i + 1}: ${line}`);
    if (named === null) throw bad;
    const rest = line.slice(named.length);
    if (rest.startsWith("\tnot-for-merge")) continue;
    if (!rest.startsWith("\t\t") || rest.length < 3) throw bad;
    if (commit === null || !useful.has(commit)) continue;
    heads.push(note(origins, rest.slice(2), named, commit));
  }

  let out = o.message ?? (origins.length ? title(repo, origins, o.into ?? null) : "");
  const tags = heads.filter((h) => repo.odb.info(h.named).type === "tag");
  if (origins.length) out += tagTexts(repo, tags);
  if (o.log > 0) {
    const log = shortlogs(repo, head, heads, o.log, o.credits ?? false);
    if (log !== "" && out !== "" && !out.endsWith("\n")) out += "\n";
    out += log;
  }
  return out === "" || out.endsWith("\n") ? out : out + "\n";
}

/** Sort one source into the list of origins. */
function note(origins: Origin[], what: BStr, named: Oid, commit: Oid): Head {
  const at = what.indexOf(" of ");
  const from = at < 0 ? what : what.slice(at + 4);
  const item = at < 0 ? "" : what.slice(0, at);
  let o = origins.find((x) => x.from === from);
  if (!o) origins.push((o = { from, names: { head: [], branch: [], remote: [], tag: [], commit: [] } }));
  const h: Head = { named, commit, name: from, branch: null };
  const plain = (s: BStr): BStr => (s.length > 1 && s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1) : s);
  if (at < 0) o.names.head.push("HEAD");
  else {
    const kind = KINDS.find(([k, one]) => k !== "commit" && item.startsWith(one));
    const name = kind ? item.slice(kind[1].length) : item;
    o.names[kind?.[0] ?? "commit"].push(name);
    if (kind) {
      const label = kind[0] === "tag" ? item : name;
      h.name = from === "." || from === "" ? plain(label) : `${label} of ${from}`;
      if (kind[0] === "branch" && from === ".") h.branch = plain(name);
    }
  }
  return h;
}

function title(repo: Repository, origins: readonly Origin[], into: BStr | null): BStr {
  const parts = origins.map(({ from, names }) => {
    const kinds = KINDS.filter(([k]) => names[k].length).map(([k, one, many]) => enumerate(one, many, names[k]));
    if (names.head.length) {
      if (kinds.length === 0) return from;
      kinds.unshift("HEAD");
    }
    return kinds.join(", ") + (from === "." ? "" : ` of ${from}`);
  });
  const branch = into ?? repo.headRef()?.replace(/^refs\/heads\//, "") ?? "HEAD";
  const quiet = suppressed(repo).some((p) => wildmatch(p, branch, { pathname: true }));
  return `Merge ${parts.join("; ")}${quiet ? "" : ` into ${branch}`}\n`;
}

/** Branches that need no mention in the title. */
function suppressed(repo: Repository): BStr[] {
  if (!repo.config.has("merge.suppressdest")) return ["main", "master"];
  return repo.config.list("merge.suppressdest", true);
}

/** The messages of merged tags, with what checking their signatures said as comments. */
function tagTexts(repo: Repository, tags: readonly Head[]): BStr {
  const prefix = commentPrefix(repo);
  const texts = tags.map((h) => {
    const { payload, signature } = splitTagSignature(bin(repo.odb.read(h.named, "tag").data));
    const body = stripSpace(payload.slice(payload.indexOf("\n\n") + 2), prefix);
    if (signature === "") return body;
    const verdict = checkSignature(repo, payload, signature).output || "gpg verification failed.\n";
    return `${body}\n${commentLines(signature + verdict, prefix)}`;
  });
  if (texts.length < 2) return texts[0] ? "\n" + texts[0] : "";
  return "\n" + texts.map((t, i) => `\n${prefix} ${tags[i]!.name}\n${t}`).join("");
}

class People {
  private readonly names = new Map<BStr, number>();
  add(name: BStr): void {
    this.names.set(name, (this.names.get(name) ?? 0) + 1);
  }
  /** "By A (2) and B (1)", or nothing when it was only `me`. */
  line(how: string, me: BStr, prefix: BStr): BStr {
    const list = [...this.names].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (list.length === 0 || (list.length === 1 && list[0]![0] === me)) return "";
    const count = ([name, n]: [BStr, number]): BStr => `${name} (${n})`;
    const text = list.length === 1 ? list[0]![0] : `${count(list[0]!)} and ${list.length === 2 ? count(list[1]!) : "others"}`;
    return `${prefix} ${how} ${text}\n`;
  }
}

function shortlogs(repo: Repository, head: Oid, heads: readonly Head[], limit: number, credits: boolean): BStr {
  const subject = new PrettyPrinter(repo, { kind: "user", text: "%s" }, { encoding: repo.config.get("i18n.commitencoding") ?? "UTF-8" });
  const prefix = commentPrefix(repo);
  const me = { author: repo.ident("author").name, committer: repo.ident("committer").name };
  let out = "";
  for (const h of heads) {
    const authors = new People();
    const committers = new People();
    const subjects: BStr[] = [];
    let count = 0;
    for (const c of walkCommits(repo, { include: [h.commit], exclude: [head] })) {
      const { author, committer } = repo.commit(c.oid);
      if (c.parents.length > 1) {
        committers.add(nameOf(committer));
        continue;
      }
      if (count === 0) committers.add(nameOf(committer));
      authors.add(nameOf(author));
      if (++count <= limit) subjects.push(subject.print(c.oid).trim() || c.oid);
    }
    out += "\n";
    if (credits) out += authors.line("By", me.author, prefix) + committers.line("Via", me.committer, prefix);
    out += count > limit ? `* ${h.name}: (${count} commits)\n` : `* ${h.name}:\n`;
    if (h.branch !== null && repo.config.bool("merge.branchdesc", false)) {
      const text = repo.config.get(`branch.${h.branch}.description`);
      if (text) for (const l of text.replace(/\n$/, "").split("\n")) out += `  : ${l}\n`;
    }
    out += subjects.map((s) => `  ${s}\n`).join("");
    if (count > limit) out += "  ...\n";
  }
  return out;
}

const nameOf = (ident: BStr): BStr => /^(.*?) ?</s.exec(ident)?.[1] ?? ident;
