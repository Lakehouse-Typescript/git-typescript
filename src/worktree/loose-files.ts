import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { SHA1 } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { unbin, type BStr } from "../util/bytes.js";
import { Attributes } from "./attributes.js";
import { Converter, isCrlfText, type ConverterHost } from "./convert.js";

/** What stands in for the repository of files outside of one. */
export function hostWithoutRepository(ctx: Context, config: Config): ConverterHost {
  return { ctx, config, workTree: null, gitDir: ctx.cwd, odb: { hash: (type, data) => ctx.platform.hash(SHA1.name, unbin(`${type} ${data.length}\0`), data) } };
}

/** Clean filters for files that a user names, by the name given, in a repository or not. */
export class LooseFiles {
  readonly converter: Converter;
  constructor(
    readonly host: ConverterHost,
    private readonly repo: Repository | null,
  ) {
    this.converter = new Converter(host, new Attributes(repo ?? { ctx: host.ctx, config: host.config }));
  }

  clean(path: BStr, data: Uint8Array, check: boolean): Uint8Array {
    return this.converter.toGit(path, data, { check, indexHasCrlf: () => this.hasCrlf(path) });
  }
  private hasCrlf(path: BStr): boolean {
    const e = this.repo?.readIndex().get(path);
    const d = e && this.repo!.odb.tryRead(e.oid)?.data;
    return !!d && isCrlfText(d);
  }
}
