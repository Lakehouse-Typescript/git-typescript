import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import { revisions } from "../revision/parse.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { quotePath, unquoteC } from "../util/quote.js";
import { normalize } from "../worktree/pathspec.js";
import { Attributes, lazyIndex, validName, type AttrValue } from "../worktree/attributes.js";

const word = (v: AttrValue | undefined): BStr => (v === undefined ? "unspecified" : v === true ? "set" : v === false ? "unset" : v);

export function checkAttr(c: Invocation): number {
  const { ctx } = c;
  let all = false;
  let cached = false;
  let stdin = false;
  let nul = false;
  let source: BStr | null = null;
  const p = new Options(ctx, ["git check-attr [--source <tree-ish>] [-a | --all | <attr>...] [--] <pathname>...", "git check-attr --stdin [-z] [--source <tree-ish>] [-a | --all | <attr>...]"])
    .bool("a,all", "report all attributes set on file", (v) => (all = v))
    .bool("cached", "use .gitattributes only from the index", (v) => (cached = v))
    .bool("stdin", "read file names from stdin", (v) => (stdin = v))
    .flag("z", "terminate input and output records by a NUL character", () => (nul = true))
    .str("source", "tree-ish", "which tree-ish to check attributes at", (v) => (source = v));
  const words = p.parse(c.args, { keepDashDash: true });
  const { repo } = c;
  if (!repo.bare) repo.enterWorkTree();

  const dashes = words.indexOf("--");
  let names: BStr[];
  let paths: BStr[];
  if (all) {
    if (dashes > 0) throw p.usageError("Attributes and --all both specified");
    [names, paths] = [[], words.slice(dashes + 1)];
  } else if (dashes === 0) throw p.usageError("No attribute specified");
  else if (dashes < 0) {
    if (!words.length) throw p.usageError("No attribute specified");
    const count = stdin ? words.length : 1;
    [names, paths] = [words.slice(0, count), words.slice(count)];
  } else [names, paths] = [words.slice(0, dashes), words.slice(dashes + 1)];
  if (stdin && paths.length) throw p.usageError("Can't specify files with --stdin");
  if (!stdin && !paths.length) throw p.usageError("No file specified");
  for (const n of names) {
    if (validName(n)) continue;
    ctx.error(`${n}: not a valid attribute name`);
    return 255;
  }

  const attributes = new Attributes(repo, cached ? "index" : "checkin", lazyIndex(repo), source === null ? null : sourceTree(repo, source));
  const quoteHigh = repo.config.bool("core.quotepath", true);
  const show = (path: BStr): void => {
    const full = repo.workTree === null ? normalize(path) : repo.tryRepoPath(path);
    if (full === null && repo.workTree !== null) repo.refuseLost(path);
    if (full === null) throw fatal(`'${path}' is outside repository at '${repo.workTree}'`);
    const list = all ? attributes.listed(full) : names.map((n): [BStr, AttrValue | undefined] => [n, attributes.get(full, n)]);
    for (const [name, value] of list) ctx.out(nul ? `${path}\0${name}\0${word(value)}\0` : `${quotePath(path, quoteHigh)}: ${name}: ${word(value)}\n`);
  };
  if (stdin) {
    for (const line of inputPaths(ctx, nul)) {
      show(line);
      ctx.stdout.flush();
    }
  } else for (const path of paths) show(path);
  return 0;
}

/** Paths from standard input; without NULs they may be quoted. */
export function* inputPaths(ctx: Context, nul: boolean): Generator<BStr> {
  for (;;) {
    const line = ctx.stdin.readRecord(nul ? 0 : 10);
    if (line === null) return;
    if (nul || line[0] !== '"') {
      yield !nul && line.endsWith("\r") ? line.slice(0, -1) : line;
      continue;
    }
    const q = unquoteC(line);
    if (!q) throw fatal("line is badly quoted");
    yield q.value;
  }
}

function sourceTree(repo: Repository, name: BStr): BStr {
  const oid = revisions(repo).find(name, { quiet: true })?.oid;
  if (oid === undefined) throw fatal(`${name}: not a valid tree-ish source`);
  return repo.peelTo(oid, "tree") ?? repo.algo.emptyTree;
}
