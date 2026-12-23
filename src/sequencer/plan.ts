import { commentPrefix } from "../commit/message.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { mergeBases } from "../revision/graph.js";
import { revisions } from "../revision/parse.js";
import { expandFormat } from "../revision/pretty.js";
import { RevisionQuery, type WalkedCommit } from "../revision/rev-list.js";
import { advise } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { branchesInUse, listWorktrees } from "../worktree/linked.js";
import { appliesCommit, item, type TodoItem } from "./todo.js";

/** Working out what a rebase has to do. */

export interface PlanOptions {
  /** Commits from here on are left alone; null takes all of them. */
  upstream: Oid | null;
  onto: Oid;
  /** Both were given, so that root commits end up on `onto`. */
  rootOnto: boolean;
  head: Oid;
  /** The branch that is moved, by its full name. */
  branch: BStr | null;
  /** Also leave out what was already part of the upstream branch at some time. */
  restrict: Oid | null;
  /** Take commits that start out without changes. */
  keepEmpty: boolean;
  /** Take commits that upstream has already. */
  reapply: boolean;
  merges: false | "cousins" | "no-cousins";
  autosquash: boolean;
  execs: readonly BStr[];
  updateRefs: boolean;
  quiet: boolean;
}

interface Plan extends PlanOptions {
  /** What starts a comment. */
  prefix: BStr;
}

interface Planned {
  c: WalkedCommit;
  empty: boolean;
  /** What the list says about it. */
  title: BStr;
  subject: BStr;
}

interface Selection {
  commits: Planned[];
  /** Commits that are left out, and what their children stand on instead. */
  gone: Map<Oid, Oid | undefined>;
}

/** Writes what a line says about a commit, in the format the user wants. */
class Titles {
  private readonly format: BStr;
  constructor(private readonly repo: Repository) {
    this.format = repo.config.get("rebase.instructionformat") || "%s";
    if (!this.format.includes("%")) throw fatal(`invalid --pretty format: # ${this.format}`);
  }
  of(oid: Oid, format = this.format): BStr {
    return expandFormat(this.repo, oid, format.replace(/^# /, "")).replace(/\n/g, " ");
  }
}

export function planRebase(repo: Repository, options: PlanOptions): TodoItem[] {
  const p: Plan = { ...options, prefix: commentPrefix(repo) };
  const { commits, gone } = selectCommits(repo, p);
  let list = p.merges ? new MergePlan(repo, p, commits, gone).list() : commits.map((x) => pickItem(p, x));
  if (p.updateRefs) list = addUpdateRefs(repo, list, p.branch, p.prefix);
  if (p.autosquash) list = moveFixups(repo, list, new Map(commits.map((x) => [x.c.oid, x.subject])));
  if (p.execs.length) list = addExecs(list, p.execs);
  if (!list.some((t) => t.kind !== "comment")) list.push(item("noop", null, ""));
  return list;
}

const pickItem = (p: Plan, x: Planned): TodoItem => item("pick", x.c.oid, note(p, x));
const note = (p: Plan, x: Planned): BStr => `# ${x.title}${x.empty ? ` ${p.prefix} empty` : ""}`;

function selectCommits(repo: Repository, p: Plan): Selection {
  const from = p.upstream ?? (p.rootOnto ? p.onto : null);
  const args: BStr[] = ["--reverse", "--topo-order", ...(p.merges ? [] : ["--no-merges"])];
  if (from === null) args.push(p.head);
  else if (p.reapply) args.push(`${from}..${p.head}`);
  else args.push("--cherry-mark", "--right-only", `${from}...${p.head}`);
  if (p.restrict !== null) args.push(`^${p.restrict}`);
  const out: Planned[] = [];
  const gone = new Map<Oid, Oid | undefined>();
  const titles = new Titles(repo);
  for (const c of RevisionQuery.parse(repo, args).walk()) {
    const [first] = c.parents;
    const empty = c.parents.length < 2 && c.tree === (first === undefined ? repo.algo.emptyTree : repo.node(first).tree);
    if (c.mark === "=" && !empty) {
      if (!p.quiet) repo.ctx.warning(`skipped previously applied commit ${revisions(repo).abbrev(c.oid)}`);
      gone.set(c.oid, first !== undefined && gone.has(first) ? gone.get(first) : first);
      continue;
    }
    if (empty && !p.keepEmpty) continue;
    out.push({ c, empty, title: titles.of(c.oid), subject: titles.of(c.oid, "%s") });
  }
  if (gone.size && !p.quiet) advise(repo.ctx, repo.config, "skippedCherryPicks", "use --reapply-cherry-picks to include skipped commits");
  return { commits: out, gone };
}

// ---- other branches

function addUpdateRefs(repo: Repository, list: readonly TodoItem[], branch: BStr | null, prefix: BStr): TodoItem[] {
  const current = repo.headRef();
  const at = new Map<Oid, BStr[]>();
  for (const r of repo.refs.list("refs/heads/")) {
    if (r.name === current || r.symref !== undefined || r.oid === null) continue;
    at.set(r.oid, [r.name, ...(at.get(r.oid) ?? [])]);
  }
  const used = branchesInUse(repo);
  const here = listWorktrees(repo).find((w) => w.current);
  if (branch !== null && here) used.set(branch, here);
  const out: TodoItem[] = [];
  for (const t of list) {
    out.push(t);
    if (t.oid === null) continue;
    for (const name of at.get(t.oid) ?? []) {
      const by = used.get(name);
      if (by) out.push({ ...item("comment", null, ""), line: `${prefix} Ref ${name} checked out at '${by.path}'` }, item("comment", null, ""));
      else out.push(item("update-ref", null, name), item("comment", null, ""));
    }
  }
  return out;
}

// ---- fixup! and friends

const MARKER = /^(fixup|squash|amend)!\s+/;

/** Move commits that are meant for an earlier one behind it, after the last one that was meant for it too. */
export function moveFixups(repo: Repository, list: readonly TodoItem[], titles: ReadonlyMap<Oid, BStr>): TodoItem[] {
  const heads: { at: number; oid: Oid; title: BStr }[] = [];
  const first = new Map<BStr, number>();
  /** What comes behind a commit now, and the last one that was put there for its sake. */
  const next = new Map<number, number>();
  const last = new Map<number, number>();
  const items = [...list];
  const moved = new Set<number>();
  list.forEach((t, i) => {
    if (t.oid === null || t.kind === "drop") return;
    const title = titles.get(t.oid) ?? new Titles(repo).of(t.oid, "%s");
    const kind = MARKER.exec(title)?.[1];
    let rest = title;
    while (kind && MARKER.test(rest)) rest = rest.replace(MARKER, "");
    if (kind && t.kind === "pick") {
      const to = first.get(rest) ?? byName(repo, heads, rest) ?? heads.find((h) => h.title.startsWith(rest))?.at;
      if (to !== undefined) {
        items[i] = { ...t, kind: kind === "squash" ? "squash" : "fixup", flag: kind === "amend" ? "-C" : "" };
        const behind = last.get(to) ?? to;
        const after = next.get(behind);
        if (after !== undefined) next.set(i, after);
        next.set(behind, i);
        last.set(to, i);
        moved.add(i);
      }
    }
    heads.push({ at: i, oid: t.oid, title });
    if (!first.has(title)) first.set(title, i);
  });
  const out: TodoItem[] = [];
  list.forEach((_, i) => {
    if (!moved.has(i)) for (let at: number | undefined = i; at !== undefined; at = next.get(at)) out.push(items[at]!);
  });
  return out;
}

function byName(repo: Repository, heads: readonly { at: number; oid: Oid }[], name: BStr): number | undefined {
  if (/[ \t]/.test(name) || name === "") return undefined;
  const oid = revisions(repo).tryCommit(name);
  return oid === null ? undefined : heads.find((h) => h.oid === oid)?.at;
}

// ---- commands to run in between

function addExecs(list: readonly TodoItem[], commands: readonly BStr[]): TodoItem[] {
  const out: TodoItem[] = [];
  const execs = commands.map((c) => item("exec", null, c));
  let pending = false;
  for (const t of list) {
    const commits = appliesCommit(t.kind) || t.kind === "merge";
    if (pending && t.kind !== "comment" && t.kind !== "fixup" && t.kind !== "squash") {
      out.push(...execs);
      pending = false;
    }
    if (commits) pending = true;
    out.push(t);
  }
  if (pending) {
    let at = out.length;
    while (at > 0 && out[at - 1]!.kind === "comment") at--;
    out.splice(at, 0, ...execs);
  }
  return out;
}

// ---- merges

/** Commits from the tip of a branch down to where it leaves what was planned before. */
interface Segment {
  tip: Oid | null;
  commits: Planned[];
  base: Oid | null;
}

/** The list for --rebase-merges: branches first, each ending in a label that merges can name. */
class MergePlan {
  private readonly known = new Map<Oid, Planned>();
  private readonly labels = new Map<Oid, BStr>();
  private readonly taken = new Set<BStr>();
  private readonly branches = new Map<Oid, BStr>();
  private readonly limit: number;

  constructor(
    private readonly repo: Repository,
    private readonly p: Plan,
    private readonly commits: readonly Planned[],
    private readonly gone: ReadonlyMap<Oid, Oid | undefined>,
  ) {
    for (const x of commits) this.known.set(x.c.oid, x);
    for (const r of repo.refs.list("refs/heads/")) if (r.oid !== null) this.branches.set(r.oid, r.name.slice("refs/heads/".length));
    this.limit = repo.config.int("rebase.maxlabellength") ?? 234;
  }

  /** What stands in for a parent that is left out. */
  private real(parent: Oid): Oid | undefined {
    return this.gone.has(parent) ? this.gone.get(parent) : parent;
  }

  list(): TodoItem[] {
    const { p, repo } = this;
    this.taken.add("onto");
    // Where the commits left the upstream is where they go to now.
    const from = p.upstream ?? p.onto;
    const left = p.upstream === null && !p.rootOnto ? undefined : mergeBases(repo, from, p.head)[0];
    this.labels.set(left ?? from, "onto");
    const tips: Oid[] = [];
    const ends = new Map<Oid, Oid[]>();
    for (const { c, title } of this.commits) {
      for (const parent of c.parents.slice(1)) {
        const tip = this.real(parent);
        if (tip === undefined || !this.known.has(tip)) continue;
        if (!this.labels.has(parent)) {
          this.labelFor(parent, mergedName(title));
          if (tip !== parent) ends.set(tip, [...(ends.get(tip) ?? []), parent]);
        }
        if (!tips.includes(tip)) tips.push(tip);
      }
    }
    const last = this.commits[this.commits.length - 1]?.c.oid ?? null;
    this.nameForks([last, ...tips]);
    const done = new Set<Oid>();
    const segments = [...tips.filter((t) => t !== last), last].flatMap((tip) => {
      const s = this.segment(tip, done);
      return s ? [s] : [];
    });
    const blank = item("comment", null, "");
    const out = [item("label", null, "onto")];
    for (const s of segments) {
      const start = this.start(s);
      out.push(blank);
      if (s.tip !== null) out.push({ ...blank, line: `${p.prefix} Branch ${this.labels.get(s.tip) ?? repo.algo.nullOid}` });
      out.push(start);
      for (const x of s.commits) {
        out.push(x.c.parents.length > 1 ? this.merge(x) : pickItem(p, x));
        for (const oid of [x.c.oid, ...(ends.get(x.c.oid) ?? [])]) {
          const own = this.labels.get(oid);
          if (own !== undefined) out.push(item("label", null, own));
        }
      }
    }
    return out;
  }

  /** Give commits a label where several branches start. */
  private nameForks(tips: readonly (Oid | null)[]): void {
    const seen = new Set<Oid>();
    for (const tip of tips) {
      const { commits, base } = this.descend(tip, seen);
      if (commits.length && base !== null && seen.has(base)) this.labelFor(base, "branch-point", false);
    }
  }

  private descend(tip: Oid | null, done: Set<Oid>): { commits: Planned[]; base: Oid | null } {
    const commits: Planned[] = [];
    let at = tip;
    while (at !== null && !done.has(at)) {
      const x = this.known.get(at);
      if (!x) break;
      commits.push(x);
      done.add(at);
      const parent = x.c.parents[0];
      at = parent === undefined ? null : (this.real(parent) ?? null);
    }
    return { commits: commits.reverse(), base: at };
  }

  private segment(tip: Oid | null, done: Set<Oid>): Segment | null {
    const { commits, base } = this.descend(tip, done);
    if (!commits.length) return null;
    return { tip: commits[commits.length - 1]!.c.oid === this.commits[this.commits.length - 1]!.c.oid ? null : tip, commits, base };
  }

  /** The line that goes to where a branch starts. */
  private start(s: Segment): TodoItem {
    const { p, repo } = this;
    if (s.base === null) return item("reset", null, p.merges === "cousins" || p.rootOnto ? "onto" : "[new root]");
    const label = this.labels.get(s.base);
    if (label === "onto" || (label === undefined && p.merges === "cousins")) return item("reset", null, "onto");
    return item("reset", null, `${label ?? revisions(repo).abbrev(s.base)} # ${this.known.get(s.base)?.title ?? new Titles(repo).of(s.base)}`);
  }

  private merge(x: Planned): TodoItem {
    const heads = x.c.parents.slice(1).map((h) => {
      const real = this.real(h) ?? h;
      return this.labels.get(h) ?? this.labels.get(real) ?? revisions(this.repo).abbrev(real);
    });
    return item("merge", x.c.oid, `${heads.join(" ")} ${note(this.p, x)}`, "-C");
  }

  private labelFor(oid: Oid, suggestion: BStr, useBranch = true): BStr {
    const had = this.labels.get(oid);
    if (had !== undefined) return had;
    let base = clean((useBranch ? this.branches.get(oid) : undefined) ?? suggestion, this.limit);
    if (base === "") base = `rev-${revisions(this.repo).abbrev(oid)}`;
    let name = base;
    // A label must not look like the full name of an object.
    const { hexsz } = this.repo.algo;
    const ambiguous = base.length === hexsz && /^[0-9a-f]+$/i.test(base);
    for (let n = 2; this.taken.has(name) || (ambiguous && name === base); n++) name = `${base}-${n}`;
    this.taken.add(name);
    this.labels.set(oid, name);
    return name;
  }
}

/** What was merged, going by the title of the merge. */
function mergedName(title: BStr): BStr {
  const m = /^Merge [^']*'([^']*)'/.exec(title) ?? /^Merge pull request .* from (.+)$/.exec(title);
  return m ? m[1]! : title;
}

/** Keep letters, digits and bytes of other characters; everything else becomes a dash. */
function clean(text: BStr, limit: number): BStr {
  const s = text.replace(/[^0-9A-Za-z\x80-\xff]+/g, "-").replace(/^-/, "");
  if (limit < 0 || s.length < limit) return s;
  let end = 0;
  for (const [ch] of s.matchAll(/[\xc0-\xff][\x80-\xbf]*|[^]/g)) {
    // One byte is kept free after plain letters only.
    if (end + ch.length > (ch.length > 1 ? limit : limit - 1)) break;
    end += ch.length;
  }
  return s.slice(0, end);
}
