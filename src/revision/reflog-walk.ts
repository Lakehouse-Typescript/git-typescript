import type { ReflogEntry } from "../refs/backend.js";
import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { approxidate, formatDate, parseDate, type DateMode } from "../util/date.js";
import { RefShortener } from "../refs/shorten.js";
import { isAncestor } from "./graph.js";
import { revisions } from "./parse.js";

export interface ReflogStep {
  entry: ReflogEntry;
  /** Like "refs/heads/main@{2}" or "HEAD@{yesterday}". */
  selector: BStr;
  shortSelector: BStr;
}

interface Source {
  name: BStr;
  /** Oldest first. */
  log: ReflogEntry[];
  /** Next entry to show, counted from the newest. */
  next: number;
  /** Count the entries, or show their dates. */
  dates: boolean;
}

/** Goes through one or more reflogs, newest entry first. */
export class ReflogWalk {
  private readonly sources: Source[] = [];
  private readonly names: RefShortener;

  /** `date`: show entries by date, in this mode, because the user asked for dates. */
  constructor(
    readonly repo: Repository,
    private readonly date: DateMode | null,
    private readonly dateMode: DateMode,
  ) {
    this.names = new RefShortener(repo.refs, false);
  }

  /** Add the log a revision argument names. False when it is not a ref with a log. */
  add(arg: BStr): boolean {
    const { repo } = this;
    let name = arg;
    let inner: BStr | null = null;
    const m = /^([^]*)@\{([^{}]*)\}(?:[^{}]*\})*$/.exec(arg);
    if (m && !/^(u|upstream|p|push|-\d+)$/i.test(m[2]!)) {
      name = m[1]!;
      inner = m[2]!;
    }
    if (name === "") name = repo.headRef() ?? "HEAD";
    const r = revisions(repo).findLog(name);
    if (!r) return false;
    if (name === "@") name = "HEAD";
    else if (name.includes("@{")) name = this.names.shorten(r.ref);
    // Names found by the other lookup rules are told in full.
    if (r.name !== name && r.name !== `refs/${name}` && r.name !== `refs/heads/${name}`) name = r.name;
    const log = repo.refs.reflog(r.ref);
    let next = 0;
    let dates = this.date !== null;
    if (inner !== null) {
      if (/^\d+$/.test(inner) && Number(inner) < 100000000) {
        next = Number(inner);
        dates = false;
      } else {
        const { clock } = repo.ctx;
        const when = parseDate(inner, clock)?.time ?? approxidate(inner, clock).time;
        while (next < log.length && log[log.length - 1 - next]!.time > when) next++;
        dates = true;
      }
    }
    this.sources.push({ name, log, next, dates });
    return true;
  }

  /** All entries but those about commits that `hidden` ones lead to. */
  *run(hidden: readonly Oid[] = []): Generator<ReflogStep> {
    for (;;) {
      let best: Source | null = null;
      let entry: ReflogEntry | null = null;
      for (const s of this.sources) {
        const e = s.log[s.log.length - 1 - s.next];
        if (e && (!entry || e.time > entry.time)) {
          best = s;
          entry = e;
        }
      }
      if (!best || !entry) return;
      const at = best.dates ? formatDate({ time: entry.time, tz: entry.tz }, this.date ?? this.dateMode, this.repo.ctx.clock) : String(best.next);
      best.next++;
      if (isAncestor(this.repo, entry.new, hidden)) continue;
      yield { entry, selector: `${best.name}@{${at}}`, shortSelector: `${this.names.shorten(best.name)}@{${at}}` };
    }
  }
}
