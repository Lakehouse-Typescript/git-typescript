import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { requestedVersion } from "../server/protocol.js";
import { receivePack as serve, type ReceiveOptions } from "../server/receive-pack.js";
import { openServed } from "../server/served-repo.js";
import { stdioWire } from "../server/wire.js";

export async function receivePack(c: Invocation): Promise<void> {
  const { ctx } = c;
  const o: ReceiveOptions = {};
  const options = new Options(ctx, ["git receive-pack <git-dir>"])
    .bool("q,quiet", "quiet", () => {})
    .bool("skip-connectivity-check", "", (v) => (o.skipConnectivityCheck = v), { hidden: true })
    .bool("stateless-rpc", "", (v) => (o.stateless = v), { hidden: true })
    .bool("http-backend-info-refs", "", (v) => (o.advertiseOnly = v), { hidden: true })
    .bool("advertise-refs", "alias of --http-backend-info-refs", (v) => (o.advertiseOnly = v), { aliasOf: "http-backend-info-refs", hint: "..." })
    .bool("reject-thin-pack-for-testing", "", () => {}, { hidden: true });
  const args = options.parse(c.args);
  if (args.length > 1) throw options.usageFatal("too many arguments");
  if (!args.length) throw options.usageFatal("you must specify a directory");
  const version = requestedVersion(ctx);
  const repo = openServed(ctx, args[0]!, false);
  await serve(repo, stdioWire(ctx), { ...o, version: version === 1 ? 1 : 0 });
}
