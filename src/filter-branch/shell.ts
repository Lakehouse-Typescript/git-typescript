import type { Context, Env } from "../context.js";
import type { SyncPipe } from "../platform/types.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { readText, writeText } from "../util/fsutil.js";
import { shQuote } from "../util/quote.js";

/** The commands that users give to change commits, by name. */
export type FilterName = "setup" | "env" | "tree" | "index" | "parent" | "msg" | "commit" | "tag_name";
export type Filters = Partial<Record<FilterName, BStr>>;

/** What filters can call. `workdir` is the directory they run in. */
const helpers = (emptyTree: string): BStr => `
map () {
	if test -r "$workdir/../map/$1"
	then
		cat "$workdir/../map/$1"
	else
		echo "$1"
	fi
}
skip_commit () {
	shift
	while test -n "$1"
	do
		shift
		map "$1"
		shift
	done
}
git_commit_non_empty_tree () {
	if test $# = 1 && test "$1" = ${emptyTree}
	then
		:
	elif test $# = 3 && test "$1" = "$(git rev-parse "$3^{tree}")"
	then
		echo "$3"
	else
		git commit-tree "$@"
	fi
}
die () {
	echo "$*" >&2
	exit 1
}
`;

/** Runs the lines we send. They come on 5, answers go to 4, and filters see neither of the two. */
const LOOP = `
exec 4>&1 1>&3 3>&- 5<&0 </dev/null
while IFS= read -r step <&5
do
	eval "$step"
done
`;

/** The shell is gone: a filter failed or ended it. */
export class ShellGone extends Error {}

/**
 * One shell for all filters of a run, so that what one sets is there for the
 * next, and commits cost no process of their own.
 */
export class FilterShell {
  private readonly pipe: SyncPipe;
  /** Where output goes when ours is no descriptor. */
  private readonly captured: BStr | null;

  constructor(
    private readonly ctx: Context,
    /** Current directory of the filters. */
    readonly dir: BStr,
    env: Env,
    filters: Filters,
    emptyTree: string,
  ) {
    const { processes } = ctx.platform;
    if (!processes) throw fatal("cannot run filters: this platform has no processes", "UNSUPPORTED");
    const { fd } = ctx.stdout;
    this.captured = fd === null ? `${dir}/../output` : null;
    const functions = helpers(emptyTree);
    const texts = Object.entries({ ...filters, functions }).map(([k, v]) => `filter_${k}=${shQuote(v)}\n`);
    this.pipe = processes.openPipe(["sh", "-c", texts.join("") + functions + LOOP, "git-filter-branch"], {
      cwd: dir,
      env: { ...env, workdir: dir } as Record<string, BStr>,
      extra: [fd === null ? "ignore" : { fd }],
      ...(ctx.stderr.fd !== null ? { stderr: { fd: ctx.stderr.fd } } : {}),
    });
    if (this.captured) this.send('exec 1>>"$workdir/../output"');
  }

  /** Run shell code and wait for it. */
  send(...steps: readonly BStr[]): void {
    if (!steps.length) return;
    this.ctx.stdout.flush();
    this.ctx.stderr.flush();
    let ok = false;
    try {
      this.pipe.write(unbin(steps.join("; ") + "; echo >&4\n"));
      ok = this.pipe.read(1).length === 1;
    } catch (e) {
      if ((e as { code?: string }).code !== "EPIPE") throw e;
    }
    if (this.captured) {
      this.ctx.out(readText(this.ctx.fs, this.captured) ?? "");
      writeText(this.ctx.fs, this.captured, "");
    }
    if (!ok) throw new ShellGone();
  }

  /** The values of variables, null for those that are not set. */
  values(names: readonly string[]): (BStr | null)[] {
    const list = names.map((n) => `"\${${n}+=$${n}}"`).join(" ");
    this.send(`printf '%s\\0' ${list} >"$workdir/../values"`);
    const all = bin(this.ctx.fs.readFile(`${this.dir}/../values`)).split("\0");
    return names.map((_, i) => (all[i] ? all[i]!.slice(1) : null));
  }

  /** End it and get its exit status. */
  close(): Promise<number> {
    this.pipe.end();
    return this.pipe.wait();
  }
}

/** Shell code that evaluates one of the filters. */
export const evaluate = (which: FilterName): BStr => `{ eval "$filter_${which}"; } 4>&- 5<&-`;
/** The same, and the end if that fails. */
export const evaluateOrDie = (which: FilterName): BStr => `${evaluate(which)} || die "${which} filter failed: $filter_${which}"`;
