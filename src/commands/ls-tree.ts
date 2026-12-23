import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { ObjectType, Oid } from "../objects/hash.js";
import { canonMode, modeStr, modeType, parseTree, TOO_DEEP } from "../objects/tree.js";
import { revisions } from "../revision/parse.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";
import { fieldFormat } from "../util/fields.js";
import { quotePath } from "../util/quote.js";
import { Pathspec } from "../worktree/pathspec.js";

interface Entry {
  mode: number;
  type: ObjectType;
  oid: Oid;
  path: BStr;
}

const LONG_FORMAT = "%(objectmode) %(objecttype) %(objectname) %(objectsize:padded)%x09%(path)";

export function lsTree(c: Invocation): number {
  const { ctx } = c;
  let onlyTrees = false;
  let recurse = false;
  let showTrees = false;
  let nul = false;
  let fullName = false;
  let fullTree = false;
  let abbrev: number | null = 0;
  let format: BStr | null = null;
  let mode = null as "long" | "name" | "object" | null;

  const p = new Options(ctx, ["git ls-tree [<options>] <tree-ish> [<path>...]"]);
  p.flag("d", "only show trees", () => (onlyTrees = true));
  p.flag("r", "recurse into subtrees", () => (recurse = true));
  p.flag("t", "show trees when recursing", () => (showTrees = true));
  p.flag("z", "terminate entries with NUL byte", () => (nul = true));
  p.mode("l,long", "include object size", () => (mode = "long"));
  p.mode("name-only", "list only filenames", () => (mode = "name"));
  p.mode("name-status", "list only filenames", () => (mode = "name"));
  p.mode("object-only", "list only objects", () => (mode = "object"));
  p.bool("full-name", "use full path names", (v) => (fullName = v));
  p.bool("full-tree", "list entire tree; not just current directory (implies --full-name)", (v) => (fullTree = v));
  p.str("format", "format", "format to use for the output", (v) => (format = v), { noNeg: true });
  p.abbrev((v) => (abbrev = v));
  const [name, ...paths] = p.parse(c.args);
  if (format !== null && mode !== null) throw p.usageFatal("--format can't be combined with other format-altering options");
  if (name === undefined) throw p.usageError();

  const { repo } = c;
  const revs = revisions(repo);
  const oid = revs.find(name)?.oid;
  if (oid === undefined) throw fatal(`Not a valid object name ${name}`, "REVISION_NOT_FOUND");
  const place = fullTree ? { ctx, prefix: "", workTree: repo.workTree, tryRepoPath: (f: BStr) => repo.tryRepoPath(f), refuseLost: (f: BStr) => repo.refuseLost(f) } : repo;
  const wanted = Pathspec.parse(place, paths, { preferCwd: true, reject: ["exclude", "icase", "glob", "attr"] }).items.map(
    (it) => new Wanted(it.match, /(?:^|[/)])\.{0,2}$/.test(it.original)),
  );
  const tree = repo.peelTo(oid, "tree");
  if (tree === null) throw fatal("not a tree object", "OBJECT_TYPE_MISMATCH");

  const quoteHigh = repo.config.bool("core.quotepath", true);
  const shown = (e: Entry): BStr => {
    const path = fullName || fullTree || repo.prefix === "" ? e.path : relativeTo(repo, e);
    return nul ? path : quotePath(path, quoteHigh);
  };
  const id = abbrev === 0 ? (e: Entry): BStr => e.oid : (e: Entry): BStr => revs.abbrev(e.oid, abbrev);
  const size = (e: Entry): BStr => (e.type === "blob" ? sizeOf(repo, e.oid) : "-");
  const line = ((): ((e: Entry) => BStr) => {
    switch (format === LONG_FORMAT ? "long" : mode) {
      case "name": return shown;
      case "object": return id;
      case "long": return (e) => `${modeStr(e.mode)} ${e.type} ${id(e)} ${(e.type === "blob" ? String(repo.odb.tryInfo(e.oid)?.size ?? "BAD") : "-").padStart(7)}\t${shown(e)}`;
    }
    if (format === null) return (e) => `${modeStr(e.mode)} ${e.type} ${id(e)}\t${shown(e)}`;
    return fieldFormat<Entry>(format, "ls-tree", (field) => {
      switch (field) {
        case "objectmode": return (e) => modeStr(e.mode);
        case "objecttype": return (e) => e.type;
        case "objectname": return id;
        case "objectsize": return size;
        case "objectsize:padded": return (e) => size(e).padStart(7);
        case "path": return shown;
        default: return null;
      }
    });
  })();
  const end = nul ? "\0" : "\n";
  const enter = showTrees || (onlyTrees && recurse);

  /** `all`: a pattern covers the whole directory. Longer ones still open the directories they go through. */
  const walk = (treeOid: Oid, prefix: BStr, active: readonly Wanted[], all: boolean, depth: number): void => {
    if (repo.tooDeep(prefix)) {
      ctx.error(TOO_DEEP);
      throw new ExitError(1);
    }
    const o = repo.odb.tryRead(treeOid);
    if (o === null) {
      ctx.error(`Could not read ${treeOid}`);
      throw new ExitError(1);
    }
    for (const x of parseTree(o.data, repo.algo)) {
      const m = canonMode(x.mode);
      const type = modeType(m);
      const below: Wanted[] = [];
      let allBelow = all;
      let open = recurse;
      for (const q of active) {
        const hit = q.at(x.name, type, depth);
        if (hit === "no") continue;
        if (hit === "below") open = true;
        if (q.length > depth + 1) below.push(q);
        else allBelow = true;
      }
      if (!allBelow && below.length === 0) continue;
      const e: Entry = { mode: m, type, oid: x.oid, path: prefix + x.name };
      const descend = type === "tree" && open;
      if (type === "tree" ? !descend || enter : !onlyTrees || type === "commit") ctx.out(line(e) + end);
      if (descend) walk(x.oid, e.path + "/", below, allBelow, depth + 1);
    }
  };
  walk(tree, "", wanted, wanted.length === 0 || wanted.some((q) => q.length === 0), 0);
  return 0;
}

/** A path to show, level by level. There are no wildcards here. */
class Wanted {
  private readonly parts: BStr[];
  /** Ends in a slash: what is inside, not the directory itself. */
  private readonly inside: boolean;

  constructor(path: BStr, inside: boolean) {
    this.inside = inside || path.endsWith("/");
    this.parts = path.split("/").filter((s) => s !== "");
  }
  get length(): number {
    return this.parts.length;
  }

  /** Whether an entry `depth` levels down is wanted itself, or only something below it. */
  at(name: BStr, type: ObjectType, depth: number): "all" | "below" | "no" {
    if (this.parts[depth] !== name) return "no";
    if (depth < this.parts.length - 1) return type === "tree" ? "below" : "no";
    if (!this.inside || type === "commit") return "all";
    return type === "tree" ? "below" : "no";
  }
}

function sizeOf(repo: Repository, oid: Oid): BStr {
  const i = repo.odb.tryInfo(oid);
  if (!i) throw fatal(`could not get object info about '${oid}'`, "OBJECT_NOT_FOUND");
  return String(i.size);
}

/** Directories above the current one, and the current one, look like "../" and "./". */
function relativeTo(repo: Repository, e: Entry): BStr {
  return repo.relPath(e.type === "tree" && repo.prefix.startsWith(e.path + "/") ? e.path + "/" : e.path);
}
