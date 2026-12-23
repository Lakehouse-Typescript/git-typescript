import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { promisorRemotes } from "./lazy-fetch.js";

/** Values in the "promisor-remote" capability, whose own separators are `,` and `;`. */
export const encodeField = (s: BStr): BStr => s.replace(/[^!-~]|[%,;]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));

/** Our own promisor remotes, for clients that want to use them directly. */
export function advertisedPromisors(repo: Repository): BStr | null {
  const { config } = repo;
  if (!config.bool("promisor.advertise")) return null;
  const fields = fieldNames(repo.ctx, config, "promisor.sendFields");
  const out: BStr[] = [];
  for (const name of promisorRemotes(repo)) {
    const url = config.get(`remote.${name}.url`);
    if (url === null || url === "") continue;
    const parts = [`name=${encodeField(name)}`, `url=${encodeField(url)}`];
    for (const f of fields) {
      const v = config.get(`remote.${name}.${f.toLowerCase()}`);
      if (v) parts.push(`${f}=${encodeField(v)}`);
    }
    out.push(parts.join(","));
  }
  return out.length ? out.join(";") : null;
}

export type PromisorField = "partialCloneFilter" | "token";

/** The field names that a setting lists. */
export function fieldNames(ctx: Context, config: Config, key: string, quiet = false): PromisorField[] {
  const known: readonly PromisorField[] = ["partialCloneFilter", "token"];
  const words = (config.get(key.toLowerCase()) ?? "").split(",").map((w) => w.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "").toLowerCase());
  if (!quiet) for (const w of words) if (w !== "" && !known.some((k) => k.toLowerCase() === w)) ctx.warning(`unsupported field '${w}' in '${key}' config`);
  return known.filter((k) => words.includes(k.toLowerCase()));
}
