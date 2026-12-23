import type { RefRecord } from "../refs/backend.js";
import type { Repository } from "../repository.js";
import { HiddenRefs, type HiddenSection } from "../refs/hidden.js";
import { isValidRefName } from "../refs/names.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";

const KINDS: Record<string, BStr> = { "--branches": "refs/heads/", "--tags": "refs/tags/", "--remotes": "refs/remotes/" };

/** A ref by the name to show, together with its real one. */
export interface SelectedRef extends RefRecord {
  full: BStr;
}

/** --all, --branches, --tags, --remotes, --glob, and the --exclude options before them. */
export class RefSets {
  private exclude: BStr[] = [];
  private hidden: HiddenRefs | null = null;

  constructor(readonly repo: Repository) {}

  /**
   * The refs `args[i]` selects: null when it is not such an option. `last` is the
   * index of the last argument used; `refs` is null for options that select nothing.
   * Names lack what the option stands for: "main" with --branches. `takes` tells
   * whether the exclusions let pass a name that is no ordinary ref.
   */
  option(args: readonly BStr[], i: number): { refs: SelectedRef[] | null; last: number; takes: (name: BStr) => boolean } | null {
    const { exclude } = this;
    const takes = (name: BStr): boolean => !exclude.some((x) => wildmatch(x, name));
    const a = args[i]!;
    const eq = a.indexOf("=");
    const name = eq < 0 ? a : a.slice(0, eq);
    const kind = KINDS[name];
    if (kind !== undefined) {
      if (this.hidden) {
        this.repo.ctx.error(`options '--exclude-hidden' and '${name}' cannot be used together`);
        return null;
      }
      return { refs: this.take(kind, eq < 0 ? null : a.slice(eq + 1)), last: i, takes };
    }
    if (a === "--all") return { refs: this.take("refs/", null, true), last: i, takes };
    if (name !== "--glob" && name !== "--exclude" && name !== "--exclude-hidden") return null;
    let last = i;
    let v = a.slice(eq + 1);
    if (eq < 0) {
      if (i + 1 >= args.length) throw fatal(`Option '${name}' requires a value`, "INVALID_ARGUMENT");
      v = args[(last = i + 1)]!;
    }
    if (name === "--glob") return { refs: this.take("refs/", v, true), last, takes };
    if (name === "--exclude") this.exclude.push(v);
    else this.excludeHidden(v);
    return { refs: null, last, takes };
  }

  excludeHidden(section: BStr): void {
    if (section !== "fetch" && section !== "receive" && section !== "uploadpack") throw fatal(`unsupported section for hidden refs: ${section}`, "INVALID_ARGUMENT");
    if (this.hidden) throw fatal("--exclude-hidden= passed more than once", "INVALID_ARGUMENT");
    this.hidden = new HiddenRefs(this.repo, section as HiddenSection);
  }

  /** Refs below `dir` that match, minus the exclusions given so far, which are then forgotten. */
  private take(dir: BStr, pattern: BStr | null, full = false): SelectedRef[] {
    const { exclude, hidden } = this;
    this.exclude = [];
    this.hidden = null;
    let p: BStr | null = null;
    if (pattern !== null) {
      p = pattern.startsWith("refs/") && full ? pattern : dir + pattern;
      if (!/[*?[]/.test(pattern)) p = p.replace(/\/*$/, "") + "/*";
    }
    const out: SelectedRef[] = [];
    for (const r of this.repo.refs.list(dir, { broken: true })) {
      // One that cannot be read must not go unnoticed; one that points nowhere may.
      if (r.broken && (r.symref !== undefined || !isValidRefName(r.name))) continue;
      if (p !== null && !wildmatch(p, r.name)) continue;
      const name = full ? r.name : r.name.slice(dir.length);
      if (!exclude.some((x) => wildmatch(x, name)) && !hidden?.hides(r.name)) out.push({ ...r, oid: r.oid ?? this.repo.algo.nullOid, name, full: r.name });
    }
    return out;
  }
}
