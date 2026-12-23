import { BundleList } from "../bundle/list.js";
import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import type { Channel } from "./channel.js";
import { hungUp, PacketWriter } from "./pktline.js";

/** Ask a server for bundles that make fetching from it cheaper. What was right in a broken answer is used. */
export async function askBundles(ctx: Context, channel: Channel, url: BStr): Promise<BundleList> {
  await channel.send(new PacketWriter(channel.reader.trace).line("command=bundle-uri").mark("delim").flush().take());
  const list = new BundleList(ctx, url);
  let good = true;
  for (let n = 2; ; n++) {
    const l = await channel.reader.line();
    if (l.mark === "eof") throw hungUp();
    if (l.text === null) break;
    if (!good) continue;
    const problem = take(list, l.text);
    if (problem === null) continue;
    good = false;
    if (problem) ctx.error(`bundle-uri: ${problem}`);
    ctx.error(`error on bundle-uri response line ${n}: ${l.text}`);
  }
  if (!good) ctx.error("could not retrieve server-advertised bundle-uri list");
  for (const c of list.complaints()) ctx.error(c);
  return list;
}

function take(list: BundleList, line: BStr): string | null {
  if (line === "") return "got an empty line";
  const eq = line.indexOf("=");
  if (eq < 0) return "line is not of the form 'key=value'";
  if (eq === 0 || eq === line.length - 1) return "line has empty key or value";
  return list.set(line.slice(0, eq), line.slice(eq + 1)) ? null : "";
}
