import { shownName } from "../cli/filename.js";
import { createBundle } from "../bundle/create.js";
import { Bundle, type BundleHeader } from "../bundle/header.js";
import { findLack, reportLack, unpackBundle } from "../bundle/unpack.js";
import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import { filterText } from "../revision/filter.js";
import { RevisionQuery } from "../revision/rev-list.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";

const CREATE = `git bundle create [-q | --quiet | --progress]
                  [--version=<version>] <file> <git-rev-list-args>`;
const VERIFY = "git bundle verify [-q | --quiet] <file>";
const LIST = "git bundle list-heads <file> [<refname>...]";
const UNBUNDLE = "git bundle unbundle [--progress] <file> [<refname>...]";

type Action = (c: Invocation, args: BStr[]) => Promise<number>;

export async function bundle(c: Invocation): Promise<number> {
  const all: Record<string, Action> = { create, verify, "list-heads": listHeads, unbundle };
  let run: Action = create;
  const cli = new Options(c.ctx, [CREATE, VERIFY, LIST, UNBUNDLE]);
  for (const [name, f] of Object.entries(all)) cli.sub(name, () => (run = f));
  const rest = cli.parse(c.args);
  try {
    return await run(c, rest);
  } catch (e) {
    if (!(e instanceof GitError) || e.exitCode !== 1) throw e;
    c.ctx.error(e.message);
    return 1;
  }
}

/** Options come before the name of the file. */
function parse(cli: Options, args: BStr[]): { file: BStr; rest: BStr[] } {
  const [file, ...rest] = cli.parse(args, { stopAtNonOption: true });
  if (file === undefined) throw cli.usageFatal("need a <file> argument");
  return { file, rest };
}

async function create(c: Invocation, args: BStr[]): Promise<number> {
  const { ctx } = c;
  let progress = ctx.stderr.isTTY;
  let version: number | null = null;
  const cli = new Options(ctx, [CREATE])
    .bool("q,quiet", "do not show progress meter", (v) => (progress = !v))
    .bool("progress", "show progress meter", (v) => (progress = v))
    .bool("all-progress", "historical; same as --progress", (v) => (progress = v), { hidden: true })
    .bool("all-progress-implied", "historical; does nothing", () => {}, { hidden: true })
    .int("version", "n", "specify bundle format version", (v) => (version = v));
  const { file, rest } = parse(cli, args);
  const repo = c.maybeRepo;
  if (!repo) throw fatal("Need a repository to create a bundle.", "NOT_A_REPOSITORY");
  let unknown: BStr | null = null;
  const query = new RevisionQuery(repo, { objects: true, fromTop: true, unknown: (list, i) => ((unknown ??= list[i]!), 1) });
  query.objects = true;
  query.parse(rest);
  if (unknown !== null) {
    ctx.error(`unrecognized argument: ${unknown as BStr}`);
    return 1;
  }
  await createBundle(repo, file, query, { version, progress });
  return 0;
}

async function verify(c: Invocation, args: BStr[]): Promise<number> {
  const { ctx } = c;
  let quiet = false;
  const { file } = parse(new Options(ctx, [VERIFY]).bool("q,quiet", "do not show bundle details", (v) => (quiet = v)), args);
  const repo = c.maybeRepo;
  if (!repo) {
    ctx.error("need a repository to verify a bundle");
    return 1;
  }
  const b = Bundle.open(ctx, file);
  b.close();
  const lack = await findLack(repo, b.header);
  if (lack && !quiet) reportLack(repo, lack);
  if (lack && lack !== "history") return 1;
  if (!quiet) describe(ctx, b.header);
  if (lack) return 1;
  ctx.err(`${file === "-" ? "<stdin>" : shownName(repo, file)} is okay\n`);
  return 0;
}

function describe(ctx: Context, h: BundleHeader): void {
  const list = (verb: string, lines: BStr[]): void => ctx.out(`The bundle ${verb} ${lines.length === 1 ? "this ref" : `these ${lines.length} refs`}:\n${lines.join("")}`);
  list("contains", h.refs.map((r) => `${r.oid} ${r.name}\n`));
  if (h.needs.length) list("requires", h.needs.map((x) => `${x} \n`));
  else ctx.out("The bundle records a complete history.\n");
  ctx.out(`The bundle uses this hash algorithm: ${h.algo.name}\n`);
  if (h.filter) ctx.out(`The bundle uses this filter: ${filterText(h.filter)}\n`);
}

async function listHeads(c: Invocation, args: BStr[]): Promise<number> {
  const { file, rest } = parse(new Options(c.ctx, [LIST]), args);
  const b = Bundle.open(c.ctx, file);
  b.close();
  showRefs(c.ctx, b.header, rest);
  return 0;
}

async function unbundle(c: Invocation, args: BStr[]): Promise<number> {
  const { ctx } = c;
  let progress = ctx.stderr.isTTY;
  const { file, rest } = parse(new Options(ctx, [UNBUNDLE]).bool("progress", "show progress meter", (v) => (progress = v)), args);
  const b = Bundle.open(ctx, file);
  try {
    const repo: Repository | null = c.maybeRepo;
    if (!repo) throw fatal("Need a repository to unbundle.", "NOT_A_REPOSITORY");
    if (!(await unpackBundle(repo, b, { progress: progress ? "Unbundling objects" : null }))) return 1;
  } finally {
    b.close();
  }
  showRefs(ctx, b.header, rest);
  return 0;
}

function showRefs(ctx: Context, h: BundleHeader, only: readonly BStr[]): void {
  for (const r of h.refs) if (!only.length || only.includes(r.name)) ctx.out(`${r.oid} ${r.name}\n`);
}
