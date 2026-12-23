import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { DiffDriver } from "./driver.js";
import { shownPath } from "./names.js";
import type { DiffOptions } from "./options.js";
import type { ShowContext } from "./output.js";
import type { PatchState } from "./patch.js";
import { withTempFiles } from "./tempfile.js";
import type { DiffPair, DiffSide } from "./types.js";

/** A program that shows the changes of a file in our place. */
export interface ExternalProgram {
  command: BStr;
  /** Exit code 1 means "differs" and 0 means "same". */
  trustExitCode: boolean;
}

/** The program for a path: from its driver, the environment, or diff.external. */
export function externalFor(driver: DiffDriver, opts: DiffOptions, cx: ShowContext): ExternalProgram | null {
  if (driver.command !== null) return { command: driver.command, trustExitCode: driver.trustExitCode };
  const { repo } = opts;
  const ctx = repo?.ctx ?? cx.ctx;
  const env = ctx?.env["GIT_EXTERNAL_DIFF"];
  if (ctx && env) return { command: env, trustExitCode: ctx.envBool("GIT_EXTERNAL_DIFF_TRUST_EXIT_CODE", false) };
  const set = repo?.config.get("diff.external");
  return set ? { command: set, trustExitCode: repo!.config.bool("diff.trustexitcode", false) } : null;
}

const modeText = (m: number): string => m.toString(8).padStart(6, "0");

/** Run the program for one pair; `facts` holds the header lines about names and ids, null for an unmerged path. Returns whether it found a difference. */
export function externalDiff(program: ExternalProgram, facts: readonly BStr[] | null, p: DiffPair, opts: DiffOptions, cx: ShowContext, st: PatchState): boolean {
  const { repo } = opts;
  const ctx = repo?.ctx ?? cx.ctx;
  if (!ctx) return false;
  const quiet = st.painter.silent;
  const name = shownPath(p.one.path, opts);
  if (quiet && !program.trustExitCode) return true;
  return withTempFiles(ctx, repo, cx, (file) => {
    const argv: BStr[] = [program.command, name];
    if (facts) {
      const side = (s: DiffSide): BStr[] => (s.mode === 0 ? ["/dev/null", ".", "."] : [file(s), s.oid, modeText(s.mode)]);
      argv.push(...side(p.one), ...side(p.two));
      const other = shownPath(p.two.path, opts);
      if (other !== name) argv.push(other, ...(facts.length ? [facts.map((l) => l + "\n").join("")] : []));
    }
    st.painter.out.flush();
    const env = { ...ctx.env, GIT_DIFF_PATH_COUNTER: String(st.counter), GIT_DIFF_PATH_TOTAL: String(st.total) };
    const r = ctx.run(argv, { shell: true, cwd: repo?.workTree ?? ctx.cwd, env, stdin: "inherit", stdout: st.painter.out === ctx.stdout ? "inherit" : "pipe" });
    if (!quiet && st.painter.out !== ctx.stdout) st.painter.out.write(r.stdout);
    if (r.error !== undefined) ctx.cannotRun(program.command, r.error);
    const ok = r.status === 0 || (program.trustExitCode && r.status === 1);
    if (!ok) throw fatal(`external diff died, stopping at ${name}`);
    return !program.trustExitCode || r.status === 1;
  });
}
