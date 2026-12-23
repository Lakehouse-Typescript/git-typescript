import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { Applier } from "../apply/engine.js";
import { applyDefaults, type ApplyOptions } from "../apply/options.js";
import { Config } from "../config/config.js";
import { globalSources } from "../setup.js";
import { bin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";
import { normalizeAbs } from "../util/paths.js";

function whitespaceAction(o: ApplyOptions, v: BStr): boolean {
  switch (v) {
    case "warn":
    case "nowarn":
    case "error":
    case "fix":
      o.whitespace = v;
      break;
    case "strip":
      o.whitespace = "fix";
      break;
    case "error-all":
      o.whitespace = "error";
      o.showErrors = null;
      break;
    default:
      return false;
  }
  return true;
}

/** Defaults for `git apply` and everything that applies patches, from configuration. */
export function applySettings(ctx: Invocation["ctx"], config: Config): { options: ApplyOptions; whitespaceSet: boolean } {
  const options = applyDefaults();
  const ws = config.get("apply.whitespace");
  if (ws !== null && !whitespaceAction(options, ws)) {
    ctx.error(`unrecognized whitespace option '${ws}'`);
    throw new ExitError(128);
  }
  const ignore = config.get("apply.ignorewhitespace");
  if (ignore === "change") options.ignoreSpace = true;
  else if (ignore !== null && !["no", "false", "never", "none"].includes(ignore)) {
    ctx.error(`unrecognized whitespace ignore option '${ignore}'`);
    throw new ExitError(128);
  }
  return { options, whitespaceSet: ws !== null };
}

export function configOf(c: Invocation): Config {
  if (c.maybeRepo) return c.maybeRepo.config;
  const config = new Config();
  for (const s of globalSources(c.ctx)) config.loadFile(s, c.ctx, {});
  return config;
}

export function apply(c: Invocation): number {
  const { ctx } = c;
  const repo = c.maybeRepo;
  const config = configOf(c);
  const { options: o, whitespaceSet } = applySettings(ctx, config);
  let wsGiven = whitespaceSet;
  let force = false;
  const only = (include: boolean) => (pattern: BStr) => void o.only.push({ pattern, include });
  const favor = (f: "ours" | "theirs" | "union") => () => void (o.favor = f);

  const p = new Options(ctx, ["git apply [<options>] [<patch>...]"])
    .call("exclude", "path", "don't apply changes matching the given path", only(false), { noNeg: true })
    .call("include", "path", "apply changes matching the given path", only(true), { noNeg: true })
    .call("p", "num", "remove <num> leading slashes from traditional diff paths", (v) => {
      if (!/^\d+$/.test(v)) throw fatal(`option -p expects a non-negative integer, got '${v}'`, "INVALID_ARGUMENT");
      o.strip = Number(v);
    })
    .bool("no-add", "ignore additions made by the patch", (v) => (o.noAdd = v))
    .bool("stat", "instead of applying the patch, output diffstat for the input", (v) => (o.stat = v))
    .noop("allow-binary-replacement", { hidden: true })
    .noop("binary", { hidden: true })
    .bool("numstat", "show number of added and deleted lines in decimal notation", (v) => (o.numstat = v))
    .bool("summary", "instead of applying the patch, output a summary for the input", (v) => (o.summary = v))
    .bool("check", "instead of applying the patch, see if the patch is applicable", (v) => (o.check = v))
    .bool("index", "make sure the patch is applicable to the current index", (v) => (o.index = v))
    .bool("N,intent-to-add", "mark new files with `git add --intent-to-add`", (v) => (o.intentToAdd = v))
    .bool("cached", "apply a patch without touching the working tree", (v) => (o.cached = v))
    .bool("unsafe-paths", "accept a patch that touches outside the working area", (v) => (o.unsafePaths = v))
    .bool("apply", "also apply the patch (use with --stat/--summary/--check)", (v) => (force = v))
    .bool("3,3way", "attempt three-way merge, fall back on normal patch if that fails", (v) => (o.threeWay = v))
    .flag("ours", "for conflicts, use our version", favor("ours"))
    .flag("theirs", "for conflicts, use their version", favor("theirs"))
    .flag("union", "for conflicts, use a union version", favor("union"))
    .str("build-fake-ancestor", "file", "build a temporary index based on embedded index information", (v) => (o.fakeAncestor = v))
    .flag("z", "paths are separated with NUL character", () => (o.nul = true))
    .int("C", "n", "ensure at least <n> lines of context match", (v) => (o.context = v), { unsigned: true })
    .call("whitespace", "action", "detect new or modified lines that have whitespace errors", (v, off) => {
      if (off) o.whitespace = "warn";
      else if (!whitespaceAction(o, v)) throw p.fail(`unrecognized whitespace option '${v}'`);
      wsGiven = true;
    })
    .bool("ignore-space-change", "ignore changes in whitespace when finding context", (v) => (o.ignoreSpace = v))
    .bool("ignore-whitespace", "ignore changes in whitespace when finding context", (v) => (o.ignoreSpace = v))
    .bool("R,reverse", "apply the patch in reverse", (v) => (o.reverse = v))
    .bool("unidiff-zero", "don't expect at least one line of context", (v) => (o.zeroContext = v))
    .bool("reject", "leave the rejected hunks in corresponding *.rej files", (v) => (o.reject = v))
    .bool("allow-overlap", "allow overlapping hunks", (v) => (o.allowOverlap = v))
    .verbosity(() => o.verbosity, (v) => (o.verbosity = v > 0 ? 1 : v < 0 ? -1 : 0))
    .bool("inaccurate-eof", "tolerate incorrectly detected missing new-line at the end of file", (v) => (o.inaccurateEof = v))
    .bool("recount", "do not trust the line counts in the hunk headers", (v) => (o.recount = v))
    .call("directory", "root", "prepend <root> to all filenames", (v) => (o.root = rootOf(v, () => p.fail(`unable to normalize directory: '${v}'`))))
    .bool("allow-empty", "don't return error for empty patches", (v) => (o.allowEmpty = v));
  const names = p.parse(c.args);

  const complain = (m: string): number => {
    ctx.error(m);
    return 128;
  };
  if (o.reject && o.threeWay) return complain("options '--reject' and '--3way' cannot be used together");
  if (o.favor && !o.threeWay) throw fatal("--ours, --theirs, and --union require --3way", "INVALID_ARGUMENT");
  if (o.threeWay) {
    if (!repo) return complain("'--3way' outside a repository");
    o.index = true;
  }
  if (o.stat || o.numstat || o.summary || o.check || o.fakeAncestor !== null) o.apply = force;
  if (o.index && !repo) return complain("'--index' outside a repository");
  if (o.cached && !repo) return complain("'--cached' outside a repository");
  if (!wsGiven && !o.apply) o.whitespace = "nowarn";

  const inputs = function* (): Generator<{ name: BStr; text: BStr }> {
    for (const given of names.length ? names : ["-"]) {
      if (given === "-") {
        yield { name: "<stdin>", text: bin(ctx.stdin.readAll()) };
        continue;
      }
      const name = given.startsWith("/") ? given : (repo?.prefix ?? "") + given;
      let text: BStr;
      try {
        text = bin(ctx.fs.readFile(ctx.abs(given)));
      } catch (e) {
        ctx.error(`can't open patch '${name}': ${strerror(e)}`);
        throw new ExitError(128);
      }
      yield { name, text };
    }
  };
  const a = new Applier(ctx, repo, o, config);
  const status = a.run(inputs());
  a.replay();
  return status;
}

function rootOf(dir: BStr, bad: () => ExitError): BStr {
  if (dir === "") return "";
  const depth = dir.startsWith("/") ? 0 : "/r".length;
  const full = normalizeAbs(depth ? `/r/${dir}` : dir);
  if (depth && full !== "/r" && !full.startsWith("/r/")) throw bad();
  const out = depth ? full.slice(3) : full;
  return out === "" ? "" : out.endsWith("/") ? out : `${out}/`;
}
