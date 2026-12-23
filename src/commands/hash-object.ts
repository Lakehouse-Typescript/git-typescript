import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { isObjectType, SHA1, type ObjectType, type Oid } from "../objects/hash.js";
import { refuseMalformed } from "../objects/store.js";
import { bytesSource, openSource, type Source } from "../packs/big-files.js";
import type { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import { unbin, type BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { relative, resolve } from "../util/paths.js";
import { unquoteC } from "../util/quote.js";
import { Attributes } from "../worktree/attributes.js";
import { Converter, isCrlfText, type ConverterHost } from "../worktree/convert.js";

export function hashObject(c: Invocation): void {
  const { ctx } = c;
  let type = "blob";
  let write = false;
  let stdins = 0;
  let fromList = false;
  let filters = true;
  let literally = false;
  let path = null as BStr | null;
  const p = new Options(ctx, [
    "git hash-object [-t <type>] [-w] [--path=<file> | --no-filters]\n                [--stdin [--literally]] [--] <file>...",
    "git hash-object [-t <type>] [-w] --stdin-paths [--no-filters]",
  ]);
  p.str("t", "type", "object type", (v) => (type = v ?? type));
  p.flag("w", "write the object into the object database", () => (write = true));
  p.bool("stdin", "read the object from stdin", (v) => (stdins = v ? stdins + 1 : 0));
  p.bool("stdin-paths", "read file names from stdin", (v) => (fromList = v));
  p.bool("no-filters", "store file as is without filters", (v) => (filters = !v));
  p.bool("literally", "just hash any random garbage to create corrupt objects for debugging Git", (v) => (literally = v));
  p.str("path", "file", "process file as it were from this path", (v) => (path = v));
  const files = p.parse(c.args);
  (c.maybeRepo?.config ?? protectedConfig(ctx)).size("core.bigfilethreshold");
  const problem =
    fromList && stdins ? "Can't use --stdin-paths with --stdin"
    : fromList && files.length ? "Can't specify files with --stdin-paths"
    : fromList && path !== null ? "Can't use --stdin-paths with --path"
    : path !== null && !filters ? "Can't use --path with --no-filters"
    : stdins > 1 ? "Multiple --stdin arguments are not supported"
    : null;
  if (problem) {
    ctx.error(problem);
    throw p.usageError();
  }

  const repo = write ? c.repo : c.maybeRepo;
  const maker = new ObjectMaker(repo, repo ?? { ctx, config: protectedConfig(ctx), workTree: null, gitDir: ctx.cwd, odb: plainHasher(c) }, { type, write, literally });
  const add = (data: Uint8Array, as: BStr | null): void => ctx.out(maker.make(data, filters ? as : null) + "\n");
  const top = repo?.workTree ?? ctx.cwd;
  /** Where a file is in the work tree; attributes are looked up there. */
  const placed = (abs: BStr): BStr => (repo?.workTree ? repo.tryRepoPath(abs) : null) ?? relative(top, abs);
  const read = (abs: BStr, shown: BStr): Uint8Array => {
    try {
      return ctx.fs.readFile(shown === "" ? "" : abs);
    } catch (e) {
      if (isErrno(e, "EISDIR")) throw fatal(`Unable to hash ${shown}`);
      throw fatal(`could not open '${shown}' for reading: ${strerror(e)}`, "NOT_FOUND");
    }
  };
  const addFile = (abs: BStr, shown: BStr, as: BStr): void => {
    const size = ctx.fs.stat(abs)?.size ?? 0;
    if (repo?.bigFiles.isBig(size) && maker.keeps(filters ? as : null)) {
      using file = openSource(ctx.fs, abs);
      ctx.out(maker.large(repo, file) + "\n");
    } else add(read(abs, shown), as);
  };
  if (stdins) add(ctx.stdin.readAll(), path === null ? null : placed(ctx.abs(path)));
  for (const f of files) addFile(ctx.abs(f), f, placed(ctx.abs(path ?? f)));
  if (!fromList) return;
  for (const line of ctx.stdin.records()) {
    let f = line.replace(/\r$/, "");
    if (f.startsWith('"')) {
      const q = unquoteC(f);
      if (!q || q.end !== f.length) throw fatal("line is badly quoted", "INVALID_ARGUMENT");
      f = q.value;
    }
    // These paths start at the top of the work tree.
    const abs = resolve(repo?.prefix ? top : ctx.cwd, f);
    addFile(abs, f, placed(abs));
    ctx.stdout.flush();
  }
}

/** Object names outside of a repository. */
function plainHasher({ ctx }: Invocation): ConverterHost["odb"] {
  return { hash: (type, data) => ctx.platform.hash(SHA1.name, unbin(`${type} ${data.length}\0`), data) };
}

class ObjectMaker {
  private readonly converter: Converter;

  constructor(
    private readonly repo: Repository | null,
    private readonly host: ConverterHost,
    private readonly o: { type: BStr; write: boolean; literally: boolean },
  ) {
    const { ctx } = host;
    this.converter = new Converter(host, new Attributes(repo ?? { ctx, config: host.config }));
  }

  /** Name of the object with this content, stored when asked for. `path` tells which filters to use. */
  make(data: Uint8Array, path: BStr | null): Oid {
    const { type, write, literally } = this.o;
    if (!isObjectType(type)) throw fatal(`invalid object type "${type}"`, "INVALID_ARGUMENT");
    if (type === "blob") {
      if (this.repo?.bigFiles.isBig(data.length) && this.keeps(path)) return this.large(this.repo, bytesSource(data));
      if (path !== null) data = this.converter.toGit(path, data, { check: write, indexHasCrlf: () => this.hasCrlf(path) });
    } else if (!literally) refuseMalformed(this.host.ctx, this.repo?.algo ?? SHA1, type, data);
    return this.repo && write ? this.repo.odb.write(type, data) : this.host.odb.hash(type as ObjectType, data);
  }

  /** Whether nothing happens to the content of a file at `path`. */
  keeps(path: BStr | null): boolean {
    return this.o.type === "blob" && (path === null || this.converter.isIdentity(path));
  }
  large(repo: Repository, from: Source): Oid {
    return this.o.write ? repo.bigFiles.store(from) : repo.bigFiles.hash(from);
  }

  /** Whether the version in the index has CRLF line ends already. */
  private hasCrlf(path: BStr): boolean {
    const e = this.repo?.readIndex().get(path);
    if (!e) return false;
    const d = this.repo!.odb.tryRead(e.oid)?.data;
    return d !== undefined && isCrlfText(d);
  }
}
