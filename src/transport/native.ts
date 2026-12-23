import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { traceGreeting } from "./capability.js";
import { LinkChannel, type Channel } from "./channel.js";
import { connect, type ConnectOptions } from "./connect.js";
import { PacketTrace } from "./pktline.js";
import { readGreeting, type Greeting } from "./remote-refs.js";
import { parseAddress, splitHostPort } from "./url.js";

export interface Session {
  channel: Channel;
  greeting: Greeting;
}

/** Start a server program and hear what it has to say about itself. */
export async function openSession(ctx: Context, url: BStr, o: ConnectOptions): Promise<Session> {
  const channel = new LinkChannel(await connect(ctx, url, o), new PacketTrace(ctx, o.who));
  try {
    const greeting = await readGreeting(channel.reader, { push: o.service === "git-receive-pack" });
    traceGreeting(ctx, greeting);
    return { channel, greeting };
  } catch (e) {
    await channel.close();
    throw e;
  }
}

/** The parts of an address, one on a line, as --diag-url shows them. */
export function describeAddress(url: BStr): BStr {
  const a = parseAddress(url);
  const lines = [`url=${url}`, `protocol=${a.protocol}`];
  if (a.protocol === "ssh") {
    const { host, port } = splitHostPort(a.host!, true);
    lines.push(`userandhost=${host}`, `port=${port ?? "NONE"}`);
  } else lines.push(`hostandport=${a.host ?? ""}`);
  lines.push(`path=${a.path}`);
  return lines.map((l) => `Diag: ${l}\n`).join("");
}
