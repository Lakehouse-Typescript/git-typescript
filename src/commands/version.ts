import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { DEFAULT_AGENT, VERSION_LINE } from "../version.js";

export function version(c: Invocation): number {
  let build = false;
  const p = new Options(c.ctx, ["git version [--build-options]"]);
  p.bool("build-options", "also print build options", (v) => (build = v));
  p.parse(c.args);
  let out = VERSION_LINE + "\n";
  if (build) {
    const n = typeof process === "undefined" ? null : process.versions;
    out += `cpu: ${typeof process === "undefined" ? "any" : process.arch}\nno commit associated with this build\nsizeof-long: 8\nsizeof-size_t: 8\nshell-path: /bin/sh\n`;
    if (n) out += `runtime: node ${n.node}\nOpenSSL: ${n["openssl"]}\nzlib: ${n["zlib"]}\n`;
    out += `agent: ${DEFAULT_AGENT}\ndefault-ref-storage-format: files\ndefault-hash: sha1\n`;
  }
  c.ctx.out(out);
  return 0;
}
