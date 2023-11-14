import { parseInteger } from "../config/config.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { DATE_FORMATS, type DateFormat } from "./identity.js";
import type { MarksFile } from "./marks.js";

const MAX_DEPTH = 8191;
const MIB = 1024 * 1024;

/** What to do with signatures. The last three look first whether a signature is good. */
export type SignMode = "abort" | "verbatim" | "warn-verbatim" | "strip" | "warn-strip" | "strip-if-invalid" | "sign-if-invalid" | "abort-if-invalid";
export interface SignRule {
  mode: SignMode;
  /** Key for new signatures; null for the usual one. */
  key: BStr | null;
}

const SIGN_MODES: Record<string, SignMode> = {
  abort: "abort", verbatim: "verbatim", ignore: "verbatim", "warn-verbatim": "warn-verbatim", warn: "warn-verbatim", strip: "strip",
  "warn-strip": "warn-strip", "strip-if-invalid": "strip-if-invalid", "sign-if-invalid": "sign-if-invalid", "abort-if-invalid": "abort-if-invalid",
};

/** Everything that options and the "feature" and "option" commands of a stream can change. */
export class Settings {
  dateFormat: DateFormat = "raw";
  force = false;
  statistics = true;
  needDone = false;
  depth: number;
  activeBranches = 5;
  maxPackSize: number;
  bigFile: number;
  catBlobFd = 1;
  packEdges: BStr | null = null;
  relativeMarks = false;
  exportMarks: MarksFile | null = null;
  importMarks: MarksFile[] = [];
  /** `importMarks` came with the stream. */
  importFromStream = false;
  commits: SignRule = { mode: "verbatim", key: null };
  tags: SignRule = { mode: "verbatim", key: null };
  submodulesFrom = new Map<BStr, MarksFile>();
  submodulesTo = new Map<BStr, MarksFile>();

  constructor(private readonly repo: Repository, private readonly ctx = repo.ctx) {
    const { config } = repo;
    this.depth = Math.min(Math.max(config.int("pack.depth") ?? 50, 0), MAX_DEPTH);
    this.maxPackSize = config.int("pack.packsizelimit") ?? 0;
    this.bigFile = config.int("core.bigfilethreshold") ?? 512 * MIB;
  }

  get unpackLimit(): number {
    const { config } = this.repo;
    return config.int("fastimport.unpacklimit") ?? config.int("transfer.unpacklimit") ?? 100;
  }

  setDateFormat(v: BStr): void {
    if (!DATE_FORMATS.includes(v)) throw fatal(`unknown --date-format argument ${v}`);
    this.dateFormat = v as DateFormat;
  }

  private count(name: string, v: BStr): number {
    if (!/^\s*\+?\d+$/.test(v)) throw notANumber(name);
    return Number(v);
  }
  private size(name: string, v: BStr): number {
    const n = parseInteger(v);
    if (typeof n !== "number" || n < 0) throw notANumber(name);
    return n;
  }

  setDepth(v: BStr): void {
    const n = this.count("depth", v);
    if (n > MAX_DEPTH) throw fatal(`--depth cannot exceed ${MAX_DEPTH}`);
    this.depth = n;
  }
  setActiveBranches(v: BStr): void {
    this.activeBranches = this.count("active-branches", v);
  }
  setCatBlobFd(v: BStr): void {
    this.catBlobFd = this.count("cat-blob-fd", v);
  }
  setBigFile(v: BStr): void {
    this.bigFile = this.size("big-file-threshold", v);
  }
  setMaxPackSize(v: BStr): void {
    let n = this.size("max-pack-size", v);
    if (n < 8192) {
      this.ctx.warning(`max-pack-size is now in bytes, assuming --max-pack-size=${n}m`);
      n *= MIB;
    } else if (n < MIB) {
      this.ctx.warning("minimum max-pack-size is 1 MiB");
      n = MIB;
    }
    this.maxPackSize = n;
  }

  setSigning(what: "commits" | "tags", v: BStr): void {
    const keyed = v.startsWith("sign-if-invalid=");
    const mode = keyed ? "sign-if-invalid" : SIGN_MODES[v];
    if (!mode) {
      this.ctx.err(`usage: unknown --signed-${what} mode '${v}'\n`);
      throw new ExitError(129);
    }
    this[what] = { mode, key: keyed ? v.slice(v.indexOf("=") + 1) || null : null };
  }

  /** A marks file named on the command line takes the place of one in the stream. */
  addImport(path: BStr, optional: boolean, fromStream: boolean): void {
    if (fromStream && this.importFromStream) throw fatal("only one import-marks command allowed per stream");
    if (!fromStream && this.importFromStream) this.importMarks = [];
    this.importFromStream = fromStream;
    this.importMarks.push({ ...this.marksFile(path), optional });
  }
  setExport(path: BStr): void {
    this.exportMarks = this.marksFile(path);
  }
  private marksFile(path: BStr): MarksFile {
    if (!this.relativeMarks || path.startsWith("/")) return this.file(path);
    const inside = `info/fast-import/${path}`;
    return { path: this.repo.gitPath(inside), shown: this.repo.shownGitPath(inside) };
  }
  private file(path: BStr): MarksFile {
    return { path: this.repo.ctx.abs(path), shown: path };
  }

  addSubmodule(which: "submodulesFrom" | "submodulesTo", v: BStr): void {
    const colon = v.indexOf(":");
    if (colon < 0) throw fatal("expected format name:filename for submodule rewrite option");
    this[which].set(v.slice(0, colon), this.file(v.slice(colon + 1)));
  }

  /** "feature" of a stream. False when it is not known. */
  feature(what: BStr, unsafe: boolean): boolean {
    const eq = what.indexOf("=");
    const name = eq < 0 ? what : what.slice(0, eq);
    const value = eq < 0 ? null : what.slice(eq + 1);
    const guard = (shown = name): void => {
      if (!unsafe) throw fatal(`feature '${shown}' forbidden in input without --allow-unsafe-features`);
    };
    if (value === null) {
      switch (name) {
        case "done": this.needDone = true; return true;
        case "force": this.force = true; return true;
        case "relative-marks": this.relativeMarks = true; return true;
        case "no-relative-marks": this.relativeMarks = false; return true;
        case "get-mark": case "cat-blob": case "ls": case "notes": case "alias": return true;
        default: return false;
      }
    }
    switch (name) {
      case "date-format": this.setDateFormat(value); return true;
      case "import-marks": case "import-marks-if-exists":
        guard();
        this.addImport(value, name !== "import-marks", true);
        return true;
      case "export-marks":
        guard(what);
        this.setExport(value);
        return true;
      case "rewrite-submodules-from": case "rewrite-submodules-to":
        guard();
        this.addSubmodule(name === "rewrite-submodules-to" ? "submodulesTo" : "submodulesFrom", value);
        return true;
      default: return false;
    }
  }

  /** "option git" of a stream. False when it is not known. */
  option(what: BStr, unsafe: boolean): boolean {
    const eq = what.indexOf("=");
    if (eq < 0) {
      if (what !== "quiet" && what !== "stats") return false;
      this.statistics = what === "stats";
      return true;
    }
    const name = what.slice(0, eq);
    const value = what.slice(eq + 1);
    switch (name) {
      case "max-pack-size": this.setMaxPackSize(value); return true;
      case "big-file-threshold": this.setBigFile(value); return true;
      case "depth": this.setDepth(value); return true;
      case "active-branches": this.setActiveBranches(value); return true;
      case "signed-commits": this.setSigning("commits", value); return true;
      case "signed-tags": this.setSigning("tags", value); return true;
      case "export-pack-edges":
        if (!unsafe) throw fatal(`option '${name}' forbidden in input without --allow-unsafe-features`);
        this.packEdges = value;
        return true;
      default: return false;
    }
  }
}

const notANumber = (name: string): Error => fatal(`--${name}: argument must be a non-negative integer`);
