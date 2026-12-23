import type { Oid } from "../objects/hash.js";
import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { isAncestor } from "../revision/graph.js";
import { matchForShow, type PushUpdate } from "../transport/push-match.js";
import { staleRefs } from "../transport/prune-refs.js";
import { localName } from "../transport/ref-map.js";
import { excluded, fillGlob, globPart, parseRefspec, sourcesOf } from "../transport/refspec.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import type { Remote } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { type TrackingBranch, trackingBranches } from "./branches.js";
import { headCandidates } from "./head.js";
import { fetchRefs, remoteNamed, shortRef } from "./query.js";

/** Tell what is known about a remote, after asking it unless told not to. */
export async function showRemote(repo: Repository, name: BStr, o: { query: boolean }): Promise<void> {
  const theirs = o.query ? await fetchRefs(repo, name) : null;
  new Report(repo, remoteNamed(repo, name), theirs).print();
}

const byName = (a: { name: BStr }, b: { name: BStr }): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const longest = (list: readonly BStr[]): number => Math.max(0, ...list.map((s) => s.length));

class Report {
  constructor(
    private readonly repo: Repository,
    private readonly remote: Remote,
    private readonly theirs: readonly RemoteRef[] | null,
  ) {}

  private out(text: BStr): void {
    this.repo.ctx.out(text);
  }

  print(): void {
    const { remote, theirs } = this;
    this.out(`* remote ${remote.name}\n  Fetch URL: ${remote.urls[0] ?? "(no URL)"}\n`);
    for (const u of remote.pushTargets.length ? remote.pushTargets : ["(no URL)"]) this.out(`  Push  URL: ${u}\n`);
    if (!theirs) this.out("  HEAD branch: (not queried)\n");
    else {
      const heads = headCandidates(theirs);
      if (!heads.length) this.out("  HEAD branch: (unknown)\n");
      else if (heads.length === 1) this.out(`  HEAD branch: ${heads[0]!}\n`);
      else this.out(`  HEAD branch (remote HEAD is ambiguous, may be one of the following):\n${heads.map((h) => `    ${h}\n`).join("")}`);
    }
    this.branches();
    this.pulls();
    this.pushes();
  }

  private branches(): void {
    const rows = this.theirs ? this.queried(this.theirs) : this.cached();
    if (!rows.length) return;
    rows.sort(byName);
    this.out(`  Remote branch${rows.length === 1 ? "" : "es"}:${this.theirs ? "" : " (status not queried)"}\n`);
    const width = longest(rows.map((r) => r.name));
    for (const r of rows) this.out(r.state === null ? `    ${r.name}\n` : `    ${r.name.padEnd(width)} ${r.state}\n`);
  }
  private queried(theirs: readonly RemoteRef[]): { name: BStr; state: BStr | null }[] {
    const { repo, remote } = this;
    const specs = remote.fetchSpecs;
    const places = new Map<BStr, (BStr | null)[]>();
    for (const s of specs) {
      if (s.negative) continue;
      const one = s.pattern ? null : fullSource(s.src, theirs);
      for (const { name } of theirs) {
        const part = s.pattern ? globPart(s.src, name) : null;
        if (part === null && name !== one) continue;
        const dst = s.dst === null ? null : part === null ? localName(s.dst) : fillGlob(s.dst, part);
        places.set(name, [...(places.get(name) ?? []), dst]);
      }
    }
    const out: { name: BStr; state: BStr | null }[] = [];
    for (const [name, all] of places) {
      if (excluded(specs, name)) out.push({ name: shortRef(name), state: "skipped" });
      else out.push({ name: shortRef(name), state: all.every((dst) => dst !== null && repo.refs.exists(dst)) ? "tracked" : `new (next fetch will store in remotes/${remote.name})` });
    }
    for (const s of staleRefs(repo, specs, theirs)) out.push({ name: shortRef(s.name), state: "stale (use 'git remote prune' to remove)" });
    return out;
  }
  private cached(): { name: BStr; state: null }[] {
    const { repo } = this;
    const specs = this.remote.fetchSpecs;
    const names = repo.refs.list().flatMap((r) => (r.symref !== undefined ? [] : sourcesOf(specs, r.name).slice(0, 1).map(shortRef)));
    return [...new Set(names)].map((name) => ({ name, state: null }));
  }

  private pulls(): void {
    const { repo, remote } = this;
    const list: TrackingBranch[] = [];
    for (const b of trackingBranches(repo)) {
      if (b.remote !== remote.name || !b.merge.length) continue;
      if (b.rebase !== "no" && b.merge.length > 1) repo.ctx.error(`invalid branch.${b.name}.merge; cannot rebase onto > 1 branch`);
      else list.push(b);
    }
    if (!list.length) return;
    this.out(`  Local branch${list.length === 1 ? "" : "es"} configured for 'git pull':\n`);
    const width = longest(list.map((b) => b.name));
    const gap = list.some((b) => b.rebase !== "no") ? " " : "";
    for (const b of list) {
      const name = `    ${b.name.padEnd(width)} `;
      const [first, ...more] = b.merge;
      if (b.rebase !== "no") {
        const how = b.rebase === "interactive" ? "interactively " : b.rebase === "merges" ? "interactively (with merges) " : "";
        this.out(`${name}rebases ${how}onto remote ${first}\n`);
        continue;
      }
      this.out(`${name}${gap}merges with remote ${first}\n`);
      for (const m of more) this.out(`    ${" ".repeat(width)} ${gap}   and with remote ${m}\n`);
    }
  }

  private pushes(): void {
    const { remote, theirs } = this;
    if (remote.mirror) return this.out("  Local refs will be mirrored by 'git push'\n");
    const rows = theirs ? this.planned(theirs) : this.configured();
    if (!rows.length) return;
    rows.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
    this.out(`  Local ref${rows.length === 1 ? "" : "s"} configured for 'git push'${theirs ? "" : " (status not queried)"}:\n`);
    const from = longest(rows.map((r) => r.from));
    const to = longest(rows.map((r) => r.to));
    for (const r of rows) {
      const line = `    ${r.from.padEnd(from)} ${r.force ? "forces to" : "pushes to"} `;
      this.out(line + (r.state === null ? `${r.to}\n` : `${r.to.padEnd(to)} (${r.state})\n`));
    }
  }
  private planned(theirs: readonly RemoteRef[]): PushRow[] {
    const { repo, remote } = this;
    const raw = remote.pushRaw.length ? remote.pushRaw : [":"];
    const updates = matchForShow(repo, theirs, raw.map((s) => parseRefspec(s, "push")));
    return updates.map((u) => ({ from: u.from === null ? "(none)" : shortRef(u.from), to: shortRef(u.name), force: u.force, state: this.state(u) }));
  }
  private state(u: PushUpdate): BStr {
    const { repo } = this;
    const commit = (oid: Oid): Oid | null => (repo.odb.has(oid) ? repo.peelTo(oid, "commit") : null);
    if (isNullOid(u.new)) return "delete";
    if (u.old === u.new) return "up to date";
    if (isNullOid(u.old)) return "create";
    const [old, now] = [commit(u.old), commit(u.new)];
    return old !== null && now !== null && isAncestor(repo, old, now) ? "fast-forwardable" : "local out of date";
  }
  private configured(): PushRow[] {
    const specs = this.remote.pushSpecs;
    if (!specs.length) return [{ from: "(matching)", to: "(matching)", force: false, state: null }];
    return specs.map((s) => {
      const from = s.matching ? "(matching)" : s.src === "" ? "(delete)" : s.src;
      return { from, to: s.matching ? "(matching)" : (s.dst ?? s.src), force: s.force, state: null };
    });
  }
}

interface PushRow {
  from: BStr;
  to: BStr;
  force: boolean;
  state: BStr | null;
}

/** The ref of the server that a refspec without a pattern means. */
function fullSource(src: BStr, theirs: readonly RemoteRef[]): BStr | null {
  for (const rule of ["", "refs/", "refs/tags/", "refs/heads/", "refs/remotes/"]) if (theirs.some((r) => r.name === rule + src)) return rule + src;
  return null;
}
