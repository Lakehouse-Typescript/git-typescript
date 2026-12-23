import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { requestedVersion } from "../server/protocol.js";
import { openServed } from "../server/served-repo.js";
import { uploadPack as run } from "../server/upload-pack.js";
import { stdioWire } from "../server/wire.js";
import { pathTrusted } from "../setup.js";
import { fetchPromised } from "../transport/lazy-fetch.js";

export async function uploadPack(c: Invocation): Promise<void> {
  const { ctx } = c;
  let stateless = false;
  let advertiseOnly = false;
  let strict = false;
  const o = new Options(ctx, ["git-upload-pack [--[no-]strict] [--timeout=<n>] [--stateless-rpc]\n                [--advertise-refs] <directory>"])
    .bool("stateless-rpc", "quit after a single request/response exchange", (v) => (stateless = v))
    .bool("http-backend-info-refs", "serve up the info/refs for git-http-backend", (v) => (advertiseOnly = v), { hidden: true })
    .bool("advertise-refs", "alias of --http-backend-info-refs", (v) => (advertiseOnly = v), { aliasOf: "http-backend-info-refs", hidden: true })
    .bool("strict", "do not try <directory>/.git/ if <directory> is no Git directory", (v) => (strict = v))
    .int("timeout", "n", "interrupt transfer after <n> seconds of inactivity", () => {});
  const args = o.parse(c.args);
  if (args.length !== 1) throw o.usageError();
  const repo = openServed(ctx, args[0]!, { strict, anyOwner: true });
  if (ctx.env["GIT_NO_LAZY_FETCH"] === undefined && !pathTrusted(ctx, "uploadpack.lazyfetchtrusted", repo.gitDir)) {
    repo.ctx.env["GIT_NO_LAZY_FETCH"] = "1";
    // Tell the client why objects are missing.
    repo.promisorFetch = fetchPromised;
  }
  await run(repo, stdioWire(ctx), { version: requestedVersion(ctx), stateless, advertiseOnly });
}
