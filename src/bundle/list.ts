import { ConfigSyntaxError, parseConfig, splitKey, type RawEntry } from "../config/config.js";
import type { Context } from "../context.js";
import { resolveRelativeUrl } from "../submodule/url.js";
import type { BStr } from "../util/bytes.js";

export interface ListedBundle {
  id: BStr;
  uri: BStr | null;
  /** Later bundles have larger ones. */
  token: bigint;
}

/** A description of several bundles that belong together. */
export class BundleList {
  /** Whether one of the bundles is as good as all of them. */
  any = false;
  byToken = false;
  private readonly byId = new Map<BStr, ListedBundle>();

  /** Relative addresses start at `base`. */
  constructor(private readonly ctx: Context, private readonly base: BStr) {}

  get bundles(): ListedBundle[] {
    return [...this.byId.values()];
  }

  /** What is wrong with the list as a whole. */
  complaints(): BStr[] {
    return this.bundles.filter((b) => b.uri === null).map((b) => `bundle '${b.id}' has no uri`);
  }

  /** Take one setting. False when it makes no sense; settings we do not know are fine. */
  set(key: BStr, value: BStr): boolean {
    const { section, subsection, name } = splitKey(key);
    if (section.toLowerCase() !== "bundle") return false;
    const what = name.toLowerCase();
    if (subsection !== null) return this.describe(subsection, what, value);
    if (what === "version") return /^[ \t]*\+?0*1$/.test(value);
    if (what === "mode") {
      if (value !== "all" && value !== "any") return false;
      this.any = value === "any";
    } else if (what === "heuristic" && value === "creationToken") this.byToken = true;
    return true;
  }

  private describe(id: BStr, what: string, value: BStr): boolean {
    let b = this.byId.get(id);
    if (!b) this.byId.set(id, (b = { id, uri: null, token: 0n }));
    if (what === "uri") {
      if (b.uri !== null) return false;
      b.uri = this.resolve(value);
    } else if (what === "creationtoken") {
      const token = parseToken(value);
      if (token === null) this.ctx.warning(`could not parse bundle list key creationToken with value '${value}'`);
      b.token = token ?? 0n;
      this.badToken ||= token === null;
    }
    return true;
  }
  badToken = false;

  private resolve(uri: BStr): BStr {
    const colon = uri.indexOf(":");
    const slash = uri.indexOf("/");
    if (slash === 0 || (colon >= 0 && (slash < 0 || colon < slash))) return uri;
    return resolveRelativeUrl(this.base, /^\.\.?\//.test(uri) ? uri : `./${uri}`);
  }
}

const LARGEST = (1n << 64n) - 1n;

/** The number at the beginning of a text, as an unsigned one with 64 bits. */
export function parseToken(text: BStr): bigint | null {
  const m = /^[ \t\n\r]*([+-]?)(\d+)/.exec(text);
  if (!m) return null;
  const n = BigInt(m[2]!);
  if (n > LARGEST) return LARGEST;
  return m[1] === "-" ? BigInt.asUintN(64, -n) : n;
}

/** Read a list written like a configuration file. Null after having told what is wrong with it. */
export function readBundleList(ctx: Context, text: BStr, file: BStr, base: BStr): BundleList | null {
  const list = new BundleList(ctx, base);
  const bad = (line: number): null => {
    ctx.error(`bad config line ${line} in file ${file}`);
    return null;
  };
  const entries: RawEntry[] = [];
  let broken: number | null = null;
  try {
    parseConfig(text, entries);
  } catch (e) {
    if (!(e instanceof ConfigSyntaxError)) throw e;
    broken = e.line;
  }
  for (const e of entries) {
    if (e.value === null && e.key.startsWith("bundle.")) ctx.error(`missing value for '${e.key}'`);
    if (e.value === null || !list.set(e.key, e.value)) return bad(e.line);
  }
  if (broken !== null) return bad(broken);
  return list.badToken ? null : list;
}
