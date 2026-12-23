import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { StorageError, type PackRefsOptions } from "../refs/backend.js";
import type { BStr } from "../util/bytes.js";

export const PACK_SYNOPSIS = "[--all] [--no-prune] [--auto] [--include <pattern>] [--exclude <pattern>]";

/** Exit status when others keep the refs locked. */
const NOT_PACKED = 255;

export const packRefs = (c: Invocation): number | void => optimize(c, "git pack-refs", c.args);

/** pack-refs, also known as `git refs optimize`. */
export function optimize(c: Invocation, name: string, args: readonly BStr[]): number | void {
  const o: PackRefsOptions = {};
  const include: BStr[] = (o.include = []);
  const exclude: BStr[] = (o.exclude = []);
  const pattern = (list: BStr[]) => (v: BStr | null): void => {
    if (v === null) list.length = 0;
    else list.push(v);
  };
  const p = new Options(c.ctx, [`${name} ${PACK_SYNOPSIS}`]);
  p.bool("all", "pack everything", (v) => (o.all = v));
  p.bool("prune", "prune loose refs (default)", (v) => (o.prune = v));
  p.bool("auto", "auto-pack refs as needed", (v) => (o.auto = v));
  p.str("include", "pattern", "references to include", pattern(include));
  p.str("exclude", "pattern", "references to exclude", pattern(exclude));
  if (p.parse(args).length) throw p.usageError();
  try {
    c.repo.refs.pack(o);
  } catch (e) {
    if (!(e instanceof StorageError)) throw e;
    c.ctx.error(e.message);
    return NOT_PACKED;
  }
}
