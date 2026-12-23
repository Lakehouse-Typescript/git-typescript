import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { Checker } from "../fsck/checker.js";
import type { CheckOptions } from "../fsck/options.js";

const USAGE = `git fsck [--tags] [--root] [--unreachable] [--cache] [--no-reflogs]
         [--[no-]full] [--strict] [--verbose] [--lost-found]
         [--[no-]dangling] [--[no-]progress] [--connectivity-only]
         [--[no-]name-objects] [--[no-]references] [<object>...]`;

export function fsck(c: Invocation): Promise<number> {
  const { ctx } = c;
  const s: CheckOptions = {
    full: true, connectivityOnly: false, strict: false, verbose: false, unreachable: false, dangling: true, root: false, tags: false,
    cache: false, reflogs: true, lostFound: false, names: false, references: true, progress: false,
  };
  let progress: boolean | null = null;
  const o = new Options(ctx, [USAGE]);
  o.bool("v,verbose", "be verbose", (v) => (s.verbose = v));
  o.bool("unreachable", "show unreachable objects", (v) => (s.unreachable = v));
  o.bool("dangling", "show dangling objects", (v) => (s.dangling = v));
  o.bool("tags", "report tags", (v) => (s.tags = v));
  o.bool("root", "report root nodes", (v) => (s.root = v));
  o.bool("cache", "make index objects head nodes", (v) => (s.cache = v));
  o.bool("reflogs", "make reflogs head nodes (default)", (v) => (s.reflogs = v));
  o.bool("full", "also consider packs and alternate objects", (v) => (s.full = v));
  o.bool("connectivity-only", "check only connectivity", (v) => (s.connectivityOnly = v));
  o.bool("strict", "enable more strict checking", (v) => (s.strict = v));
  o.bool("lost-found", "write dangling objects in .git/lost-found", (v) => (s.lostFound = v));
  o.bool("progress", "show progress", (v) => (progress = v));
  o.bool("name-objects", "show verbose names for reachable objects", (v) => (s.names = v));
  o.bool("references", "check reference database consistency", (v) => (s.references = v));
  const heads = o.parse(c.args);
  if (s.lostFound) {
    s.full = true;
    s.reflogs = false;
  }
  s.progress = (progress ?? ctx.stderr.isTTY) && !s.verbose;
  return new Checker(c.repo, s).run(heads);
}
