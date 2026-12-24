import type { Invocation } from "../cli/command.js";
import type { Context } from "../context.js";
import { Options } from "../cli/options.js";
import { requestedVersion } from "../server/protocol.js";
import { openForFetch } from "../server/service.js";
import { uploadPack as run } from "../server/upload-pack.js";
import { limited, stdioWire, TimedOut, type Wire } from "../server/wire.js";

export async function uploadPack(c: Invocation): Promise<void> {
  const { ctx } = c;
  let stateless = false;
  let advertiseOnly = false;
  let strict = false;
  let timeout = 0;
  const o = new Options(ctx, ["git-upload-pack [--[no-]strict] [--timeout=<n>] [--stateless-rpc]\n                [--advertise-refs] <directory>"])
    .bool("stateless-rpc", "quit after a single request/response exchange", (v) => (stateless = v))
    .bool("http-backend-info-refs", "serve up the info/refs for git-http-backend", (v) => (advertiseOnly = v), { hidden: true })
    .bool("advertise-refs", "alias of --http-backend-info-refs", (v) => (advertiseOnly = v), { aliasOf: "http-backend-info-refs", hidden: true })
    .bool("strict", "do not try <directory>/.git/ if <directory> is no Git directory", (v) => (strict = v))
    .int("timeout", "n", "interrupt transfer after <n> seconds of inactivity", (n) => (timeout = n));
  const args = o.parse(c.args);
  if (args.length !== 1) throw o.usageError();
  try {
    await run(openForFetch(ctx, args[0]!, strict), timeout > 0 ? patientWire(ctx, timeout) : stdioWire(ctx), { version: requestedVersion(ctx), stateless, advertiseOnly });
  } catch (e) {
    if (e instanceof TimedOut) ctx.platform.dieOf?.("SIGALRM");
    throw e;
  }
}

/** Input that can be waited for with a limit. */
function patientWire(ctx: Context, seconds: number): Wire {
  const processes = ctx.platform.processes;
  if (!processes || ctx.stdin.fd === null) return stdioWire(ctx);
  let source: Wire["source"];
  try {
    source = processes.attach(ctx.stdin.fd, "r").source;
  } catch {
    // A file keeps nobody waiting.
    return stdioWire(ctx);
  }
  return { ...stdioWire(ctx), source: limited(source, seconds) };
}
