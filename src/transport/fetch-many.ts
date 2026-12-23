import { runGit } from "../cli/nested.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { inParallel } from "../util/parallel.js";

/** Settings that go along to the fetches started for single remotes and submodules. */
export interface PassedOn {
  dryRun: boolean;
  /** null when neither way was asked for. */
  prune: boolean | null;
  pruneTags: boolean | null;
  updateHeadOk: boolean;
  force: boolean;
  keep: boolean;
  recurse: "yes" | "no" | "on-demand" | null;
  tags: "all" | "none" | null;
  verbosity: number;
  family?: 4 | 6 | undefined;
  writeHead: boolean;
  porcelain: boolean;
}

export function passedOn(o: PassedOn): BStr[] {
  const out: BStr[] = [];
  const add = (on: unknown, ...words: BStr[]): void => {
    if (on) out.push(...words);
  };
  add(o.dryRun, "--dry-run");
  if (o.prune !== null) out.push(o.prune ? "--prune" : "--no-prune");
  if (o.pruneTags !== null) out.push(o.pruneTags ? "--prune-tags" : "--no-prune-tags");
  add(o.updateHeadOk, "--update-head-ok");
  add(o.force, "--force");
  add(o.keep, "--keep");
  if (o.recurse !== null) out.push({ yes: "--recurse-submodules", no: "--no-recurse-submodules", "on-demand": "--recurse-submodules=on-demand" }[o.recurse]);
  if (o.tags !== null) out.push(o.tags === "all" ? "--tags" : "--no-tags");
  for (let i = Math.min(o.verbosity, 2); i > 0; i--) out.push("-v");
  add(o.verbosity < 0, "-q");
  add(o.family === 4, "--ipv4");
  add(o.family === 6, "--ipv6");
  add(!o.writeHead, "--no-write-fetch-head");
  add(o.porcelain, "--porcelain");
  return out;
}

/** Fetch from several remotes, each in a command of its own. */
export async function fetchMany(repo: Repository, names: readonly BStr[], o: PassedOn & { jobs: number; serverOptions: readonly BStr[] }): Promise<number> {
  const { ctx } = repo;
  const argv = ["-c", "fetch.bundleURI=", "fetch", "--append", "--no-auto-gc", "--no-write-commit-graph", ...o.serverOptions.map((x) => `--server-option=${x}`), ...passedOn(o)];
  const announce = (name: BStr): void => {
    if (o.verbosity >= 0 && !o.porcelain) ctx.out(`Fetching ${name}\n`);
  };
  let status = 0;
  if (o.jobs === 1 || names.length === 1) {
    for (const name of names) {
      announce(name);
      const r = await runGit(ctx, [...argv, name], { stdout: "inherit", stderr: "inherit" });
      if (r.status === 0) continue;
      ctx.error(`could not fetch ${name}`);
      status = 1;
    }
    return status;
  }
  const left = [...names];
  await ctx.trace.regionAsync("fetch", "fetch-multiple", () =>
    inParallel(ctx, o.jobs, "parallel/fetch", () => {
      const name = left.shift();
      if (name === undefined) return null;
      announce(name);
      return {
        run: async (err) => {
          const r = await runGit(ctx, [...argv, "--end-of-options", name], { stdout: "inherit", stderr: err });
          if (r.status !== 0) {
            err.write(`could not fetch '${name}' (exit code: ${r.status})\n`);
            status = 1;
          }
          return r.status;
        },
      };
    }),
  );
  return status;
}
