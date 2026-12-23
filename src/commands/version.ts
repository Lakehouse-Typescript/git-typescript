import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Context } from "../context.js";
import { VERSION_LINE } from "../version.js";

/** The version and what it was built for, one fact per line. */
export function versionText(ctx: Context, build: boolean): string {
  if (!build) return VERSION_LINE + "\n";
  const { machine, runtime } = ctx.platform.facts();
  const library = runtime.some(([name]) => name === "OpenSSL") ? "OPENSSL" : "BLK";
  const facts = [
    ["cpu", machine], ["sizeof-long", "8"], ["sizeof-size_t", "8"], ["shell-path", "/bin/sh"], ...runtime,
    ["SHA-1", `SHA1_${library}`], ["SHA-256", `SHA256_${library}`], ["default-ref-storage-format", "files"], ["default-hash", "sha1"],
  ];
  return [VERSION_LINE, ...facts.map(([name, value]) => `${name}: ${value}`)].join("\n") + "\n";
}

export function version(c: Invocation): number {
  let build = false;
  const p = new Options(c.ctx, ["git version [--build-options]"]);
  p.bool("build-options", "also print build options", (v) => (build = v));
  p.parse(c.args);
  c.ctx.out(versionText(c.ctx, build));
  return 0;
}
