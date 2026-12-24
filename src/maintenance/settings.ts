import { badVariable, missingValue } from "../config/config.js";
import type { Repository } from "../repository.js";
import { isHex, type BStr } from "../util/bytes.js";
import { approxidate, parseExpiry } from "../util/date.js";
import { fatal } from "../util/errors.js";
import { exists, readDirOrEmpty } from "../util/fsutil.js";
import type { Pack } from "../objects/pack.js";

/** What the configuration says about collecting garbage, checked before anything is touched. */
export class GcSettings {
  readonly packRefs: boolean;
  /** Some reflog entries get old at some point. */
  readonly expireReflogs: boolean;
  readonly aggressiveDepth: number;
  readonly aggressiveWindow: number;
  readonly cruft: boolean;
  readonly maxCruftSize: number;
  /** Unreachable objects older than this go. */
  readonly prune: BStr;
  readonly pruneWorktrees: BStr;
  readonly logExpiry: BStr;
  readonly detach: boolean;
  readonly filter: BStr | null;
  readonly filterTo: BStr | null;
  readonly bigPack: number;
  readonly writeGraph: boolean;

  constructor(private readonly repo: Repository) {
    const { config } = repo;
    this.packRefs = config.entry("gc.packrefs")?.value === "notbare" ? repo.workTree !== null : config.bool("gc.packrefs", true);
    this.expireReflogs = this.ages("gc.reflogexpire") || this.ages("gc.reflogexpireunreachable");
    this.aggressiveWindow = config.int("gc.aggressivewindow", 250);
    this.aggressiveDepth = config.int("gc.aggressivedepth", 50);
    this.detach = config.bool("gc.autodetach", true);
    this.cruft = config.bool("gc.cruftpacks", true);
    this.maxCruftSize = config.int("gc.maxcruftsize", 0);
    this.prune = this.expiry("gc.pruneexpire", "2.weeks.ago");
    this.pruneWorktrees = this.expiry("gc.worktreepruneexpire", "3.months.ago");
    this.logExpiry = this.expiry("gc.logexpiry", "1.day.ago");
    this.bigPack = config.int("gc.bigpackthreshold", 0);
    this.filter = config.get("gc.repackfilter") || null;
    this.filterTo = config.get("gc.repackfilterto") || null;
    this.writeGraph = config.bool("gc.writecommitgraph", true);
  }

  private expiry(key: BStr, usual: BStr): BStr {
    const e = this.repo.config.entry(key);
    if (!e) return usual;
    if (e.value === null) throw missingValue(e);
    if (e.value === "now" || e.value === "never") return e.value;
    const { clock } = this.repo.ctx;
    const { ok, time } = approxidate(e.value, clock);
    if (!ok || time >= clock.now()) throw badVariable(e, `Invalid ${key}: '${e.value}'`);
    return e.value;
  }

  private ages(key: BStr): boolean {
    const v = this.repo.config.get(key);
    if (v === null) return true;
    const t = parseExpiry(v, this.repo.ctx.clock);
    if (t === null) throw fatal(`failed to parse '${key}' value '${v}'`, "INVALID_ARGUMENT");
    return t !== 0;
  }
}

/** How much may lie around before it is worth doing something. Zero or less switches a limit off. */
export interface AutoLimits {
  loose: number;
  packs: number;
}

export const autoLimits = ({ config }: Repository): AutoLimits => ({ loose: config.int("gc.auto", 6700), packs: config.int("gc.autopacklimit", 50) });

/** Ids are spread evenly, so one of 256 directories tells how many loose objects there are. */
export function manyLoose(repo: Repository, limit: number): boolean {
  const digits = repo.algo.hexsz - 2;
  const found = readDirOrEmpty(repo.ctx.fs, `${repo.odb.dir}/17`).filter((e) => e.name.length === digits && isHex(e.name)).length;
  return found > Math.ceil(limit / 256);
}

/** Our own packs that may be replaced. */
export const freePacks = (repo: Repository): Pack[] => repo.odb.packs().filter((p) => p.local && !exists(repo.ctx.fs, p.sidecar("keep")));

export interface Excess {
  loose: boolean;
  packs: boolean;
}

/** What there is too much of, or null when the repository is fine. */
export function excess(repo: Repository): Excess | null {
  const limits = autoLimits(repo);
  if (limits.loose <= 0) return null;
  const packs = limits.packs > 0 && freePacks(repo).length > limits.packs;
  const loose = manyLoose(repo, limits.loose);
  return packs || loose ? { packs, loose } : null;
}
