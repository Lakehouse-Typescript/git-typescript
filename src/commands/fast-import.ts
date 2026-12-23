import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import { Importer } from "../fast-import/importer.js";
import { Settings } from "../fast-import/settings.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, GitError } from "../util/errors.js";
import { MemoryOutput } from "../util/io.js";

function options(ctx: Context, s: Settings, allowUnsafe: () => void): Options {
  const one = { noNeg: true };
  const hidden = { hidden: true };
  return new Options(ctx, ["git fast-import [<options>]"])
    .group("Common")
    .call("date-format", "fmt", "format of the commit/tag dates", (v) => s.setDateFormat(v), one)
    .flag("stats", "display some basic statistics (objects, packfiles and memory)", () => (s.statistics = true))
    .flag("quiet", "disable the output shown by --stats", () => (s.statistics = false))
    .flag("force", "force updating modified existing branches", () => (s.force = true))
    .flag("done", "require a terminating 'done' command", () => (s.needDone = true))
    .call("max-pack-size", "n", "maximum size of each output pack file", (v) => s.setMaxPackSize(v), one)
    .call("big-file-threshold", "n", "maximum size of a blob that will be deltified", (v) => s.setBigFile(v), one)
    .call("depth", "n", "maximum delta depth", (v) => s.setDepth(v), one)
    .call("active-branches", "n", "maximum number of branches to maintain active", (v) => s.setActiveBranches(v), one)
    .group("Marks")
    .call("import-marks", "file", "import marks from <file>", (v) => s.addImport(v, false, false), one)
    .call("import-marks-if-exists", "file", "import marks from <file> if it exists", (v) => s.addImport(v, true, false), one)
    .call("export-marks", "file", "dump marks to <file>", (v) => s.setExport(v), one)
    .bool("relative-marks", "are --(import|export)-marks= paths relative to '.git/info/fast-import'?", (v) => (s.relativeMarks = v))
    .group("Submodule rewrite")
    .call("rewrite-submodules-from", "name:filename", "rewrite object IDs for submodule <name> from <filename>", (v) => s.addSubmodule("submodulesFrom", v), one)
    .call("rewrite-submodules-to", "name:filename", "rewrite object IDs for submodule <name> to <filename>", (v) => s.addSubmodule("submodulesTo", v), one)
    .group("Signing")
    .call("signed-commits", "mode", "how to handle signed commits", (v) => s.setSigning("commits", v), one)
    .call("signed-tags", "mode", "how to handle signed tags", (v) => s.setSigning("tags", v), one)
    .group("Advanced", hidden)
    .flag("allow-unsafe-features", "allow unsafe mark commands from the stream", allowUnsafe, hidden)
    .call("export-pack-edges", "file", "dump edge commits to <file>", (v) => (s.packEdges = v), { ...one, ...hidden })
    .call("cat-blob-fd", "fd", "write some responses to <fd> instead of stdout", (v) => s.setCatBlobFd(v), { ...one, ...hidden });
}

/**
 * The command line goes before the settings in the stream, so it is applied after them. Only
 * one option has to be known from the start; mistakes are reported when it is really read.
 */
function allowsUnsafe(c: Invocation): boolean {
  let unsafe = false;
  const out = new MemoryOutput();
  try {
    options(c.ctx.derive({ stdout: out, stderr: new MemoryOutput() }), new Settings(c.repo), () => (unsafe = true)).parse(c.args, { stopAtNonOption: true });
  } catch (e) {
    if (!(e instanceof ExitError) && !(e instanceof GitError)) throw e;
    if (e instanceof ExitError && e.status === 0) {
      c.ctx.stdout.write(out.bytes());
      throw e;
    }
  }
  return unsafe;
}

export function fastImport(c: Invocation): number {
  const { ctx, repo } = c;
  const unsafe = allowsUnsafe(c);
  const settings = new Settings(repo);
  const importer = new Importer(repo, settings, unsafe, () => {
    const o = options(ctx, settings, () => {});
    if (o.parse(c.args).length > 0) throw o.usageError();
  });
  try {
    return importer.run();
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    if (e.detail !== null) ctx.error(e.detail);
    ctx.report("fatal: ", e.message);
    importer.crash(e.message);
    throw new ExitError(e.exitCode);
  }
}
