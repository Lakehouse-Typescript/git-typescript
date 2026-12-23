import type { Invocation } from "../cli/command.js";
import { isUsageRequest } from "../cli/options.js";
import { runGit } from "../cli/nested.js";
import { COMMANDS } from "../cli/registry.js";
import { modeStr } from "../objects/tree.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";

const USAGE = "usage: git merge-index [-o] [-q] <merge-program> (-a | [--] [<filename>...])\n";

export async function mergeIndex(c: Invocation): Promise<number> {
  const { ctx, repo } = c;
  const args = [...c.args];
  if (isUsageRequest(args)) {
    ctx.out(USAGE);
    return 0;
  }
  const take = (flag: BStr): boolean => args[0] === flag && args.shift() !== undefined;
  const all = take("-o");
  const quiet = take("-q");
  const program = args.shift();
  if (program === undefined || args.length === 0) {
    ctx.err(USAGE);
    return 129;
  }
  const ix = repo.readIndex();
  let failures = 0;

  const start = async (argv: BStr[]): Promise<number> => {
    const builtin = program.startsWith("git-") ? program.slice(4) : "";
    if (COMMANDS[builtin]) return (await runGit(ctx, [builtin, ...argv], { stdout: "inherit", cwd: repo.workTree ?? ctx.cwd })).status;
    const r = ctx.run([program, ...argv], { stdout: "inherit", cwd: repo.workTree ?? ctx.cwd });
    if (r.error !== undefined) ctx.error(`cannot run ${program}: ${strerror({ code: r.error })}`);
    return r.error === undefined ? r.status : -1;
  };
  const merge = async (path: BStr): Promise<void> => {
    const s = ix.stages(path);
    if (!s.some((e) => e)) return;
    const status = await start([...s.map((e) => e?.oid ?? ""), path, ...s.map((e) => (e ? modeStr(e.mode) : ""))]);
    if (status === 0) return;
    failures++;
    if (all) return;
    if (!quiet) throw fatal("merge program failed");
    throw new ExitError(1);
  };

  let plain = false;
  for (const a of args) {
    if (!plain && a.startsWith("-")) {
      if (a === "--") plain = true;
      else if (a === "-a") for (const p of new Set(ix.entries.filter((e) => e.stage !== 0).map((e) => e.path))) await merge(p);
      else throw fatal(`git merge-index: unknown option ${a}`);
      continue;
    }
    if (!ix.stages(a).some((e) => e) && !ix.has(a)) throw fatal(`git merge-index: ${a} not in the cache`);
    await merge(a);
  }
  if (failures && !quiet) throw fatal("merge program failed");
  return failures;
}
