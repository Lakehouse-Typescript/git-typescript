import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { toHex, type BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { shQuote } from "../util/quote.js";
import { Attributes, type AttrValue } from "../worktree/attributes.js";
import { Converter, isBinary } from "../worktree/convert.js";
import { DEFAULT_MARKER_SIZE, merge3, type Merge3Options } from "./merge3.js";

/** Merging one file with the driver its attributes ask for. */

export interface FileMergeOptions {
  /** Path that decides about attributes. */
  path: BStr;
  labels?: Merge3Options["labels"];
  style?: Merge3Options["style"];
  favor?: Merge3Options["favor"];
  xdiff?: Pick<Merge3Options, "algorithm" | "all" | "change" | "atEol" | "crAtEol" | "level">;
  /** Added to the marker length, so that nested conflicts can be told apart. */
  extraMarkers?: number;
  /** The result only serves as an ancestor for another merge. */
  virtual?: boolean;
  /** Pass all versions through checkout and checkin first. */
  renormalize?: boolean;
}
export interface FileMergeResult {
  text: Uint8Array;
  status: "clean" | "conflict" | "binary";
}

/** A merge driver did not do its work or a tree is broken, so nothing is known about the result. */
export class MergeFailure extends GitError {
  /** `path` is the file it is about; without one everything has been said already. */
  constructor(readonly path: BStr | null) {
    super("MERGE_FAILED", "failure to merge");
  }
  explain(repo: Repository): void {
    if (this.path !== null) repo.ctx.error(`failed to execute internal merge for ${this.path}`);
  }
}

const BIG_FILE = 512 * 1024 * 1024;

export function looksBinary(repo: Repository, data: Uint8Array): boolean {
  return isBinary(data) || data.length > (repo.config.int("core.bigfilethreshold") ?? BIG_FILE);
}

/** Runs file merges for one repository, remembering attributes and filters between files. */
export class FileMerger {
  private converter: Converter | null = null;
  constructor(
    readonly repo: Repository,
    private readonly attributes = new Attributes(repo),
  ) {}

  /** The same merger with .gitattributes files coming from somewhere else. */
  with(attributes: Attributes): FileMerger {
    return new FileMerger(this.repo, attributes);
  }

  /** What a version looks like after a checkout and checkin. */
  canonical(path: BStr, data: Uint8Array): Uint8Array {
    const c = (this.converter ??= new Converter(this.repo, this.attributes));
    return c.toGit(path, c.toWorktree(path, data));
  }

  markerSize(path: BStr): number {
    const v = this.attributes.get(path, "conflict-marker-size");
    const n = typeof v === "string" && /^[ \t]*\+?\d+/.test(v) ? parseInt(v, 10) : 0;
    return n > 0 ? n : DEFAULT_MARKER_SIZE;
  }

  /** Name of the driver, following merge.default and, for ancestors, merge.<name>.recursive. */
  private driver(attr: AttrValue | undefined, virtual: boolean): { name: BStr; command: BStr | null } {
    const { config } = this.repo;
    const resolve = (name: BStr): { name: BStr; command: BStr | null } => {
      const command = config.get(`merge.${name}.driver`);
      if (command !== null) return { name, command };
      return { name: name === "binary" || name === "union" ? name : "text", command: null };
    };
    if (attr === true) return { name: "text", command: null };
    if (attr === false) return { name: "binary", command: null };
    const d = resolve(attr ?? config.get("merge.default") ?? "text");
    const inner = virtual && d.command !== null ? config.get(`merge.${d.name}.recursive`) : null;
    return inner !== null ? resolve(inner) : d;
  }

  merge(base: Uint8Array, ours: Uint8Array, theirs: Uint8Array, o: FileMergeOptions): FileMergeResult {
    if (o.renormalize) [base, ours, theirs] = [this.canonical(o.path, base), this.canonical(o.path, ours), this.canonical(o.path, theirs)];
    const size = this.markerSize(o.path) + (o.extraMarkers ?? 0);
    const { name, command } = this.driver(this.attributes.get(o.path, "merge"), o.virtual ?? false);
    if (command !== null) return this.external(name, command, base, ours, theirs, size, o);
    let favor = o.favor ?? null;
    const opaque = name === "binary" || looksBinary(this.repo, base) || looksBinary(this.repo, ours) || looksBinary(this.repo, theirs);
    if (opaque) {
      if (o.virtual) return { text: base, status: "clean" };
      if (favor === "ours") return { text: ours, status: "clean" };
      if (favor === "theirs") return { text: theirs, status: "clean" };
      return { text: ours, status: "binary" };
    }
    if (name === "union") favor = "union";
    const r = merge3(base, ours, theirs, { ...o.xdiff, labels: o.labels, style: o.style, favor, markerSize: size });
    return { text: r.text, status: r.conflicts ? "conflict" : "clean" };
  }

  /** Hand the versions to a configured command as files; it leaves its result in the second one. */
  private external(name: BStr, command: BStr, base: Uint8Array, ours: Uint8Array, theirs: Uint8Array, size: number, o: FileMergeOptions): FileMergeResult {
    const { ctx } = this.repo;
    const cwd = this.repo.workTree ?? ctx.cwd;
    const files = [base, ours, theirs].map((data) => {
      const f = `.merge_file_${toHex(ctx.platform.randomBytes(3))}`;
      ctx.fs.writeFile(`${cwd}/${f}`, data, { mode: 0o600 });
      return f;
    });
    try {
      const values: Record<string, BStr> = {
        O: files[0]!, A: files[1]!, B: files[2]!, L: String(size), P: shQuote(o.path),
        S: shQuote(o.labels?.base ?? ""), X: shQuote(o.labels?.ours ?? ""), Y: shQuote(o.labels?.theirs ?? ""), "%": "%",
      };
      const line = command.replace(/%([OABLPSXY%])/g, (_, c: string) => values[c]!);
      const r = ctx.run([line], { shell: true, cwd, stdout: "inherit" });
      ctx.tellDeath(line, r);
      if (r.signal !== null || r.status > 128) throw new MergeFailure(o.path);
      const out = `${cwd}/${files[1]!}`;
      if (!ctx.fs.stat(out)) {
        ctx.error(`Could not stat ${files[1]!}: No such file or directory`);
        throw new MergeFailure(o.path);
      }
      return { text: ctx.fs.readFile(out), status: r.status === 0 ? "clean" : "conflict" };
    } finally {
      for (const f of files) removeFile(ctx.fs, `${cwd}/${f}`);
    }
  }
}

/** One version of a file for a merge. */
export function blobToMerge(repo: Repository, oid: Oid): Uint8Array {
  if (oid === repo.algo.emptyBlob) return new Uint8Array(0);
  if (!repo.odb.has(oid) && repo.partial) repo.prefetch([oid]);
  if (!repo.odb.has(oid)) throw fatal(`unable to read blob object ${oid}`, "OBJECT_NOT_FOUND");
  return repo.blob(oid);
}
