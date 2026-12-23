import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { introduce, type Place } from "./capability.js";
import type { Channel } from "./channel.js";
import { hungUp, PacketWriter } from "./pktline.js";
import type { Greeting } from "./remote-refs.js";

export type InfoField = "size" | "type";
/** What a server knows about one object. */
export type RemoteInfo = Partial<Record<InfoField, BStr>>;

/** Ask a server about objects without fetching them. Null for those it does not have. */
export async function askObjectInfo(at: Place, channel: Channel, greeting: Greeting, oids: readonly Oid[], fields: readonly InfoField[]): Promise<(RemoteInfo | null)[]> {
  const { caps, algo } = greeting;
  if (greeting.version < 2) throw fatal("object-info requires protocol v2", "UNSUPPORTED");
  if (!caps.has("object-info")) throw fatal("object-info capability is not enabled on the server", "UNSUPPORTED");
  const w = new PacketWriter(channel.reader.trace);
  w.line("command=object-info");
  for (const c of introduce(at, greeting)) w.line(c);
  if (caps.has("object-format")) w.line(`object-format=${algo.name}`);
  w.mark("delim");
  const asked = fields.filter((f) => caps.lists("object-info", f));
  for (const f of asked) w.line(f);
  for (const o of oids) w.line(`oid ${o}`);
  await channel.send(w.flush().take());
  const next = async (): Promise<BStr> => {
    const l = await channel.reader.line();
    if (l.text !== null) return l.text;
    throw l.mark === "eof" ? hungUp() : fatal("object-info: unexpected end of the answer", "PROTOCOL_ERROR");
  };
  const order: BStr[] = [];
  for (let i = 0; i < asked.length; i++) order.push(await next());
  const out: (RemoteInfo | null)[] = [];
  for (const oid of oids) {
    const [id, ...values] = (await next()).split(" ");
    if (id !== oid) throw fatal(`object-info: expected ${oid}, received '${id}'`, "PROTOCOL_ERROR");
    if (values.length === 1 && values[0] === "") out.push(null);
    else out.push(Object.fromEntries(order.map((f, i) => [f, values[i] ?? ""])));
  }
  if ((await channel.reader.line()).mark !== "flush") throw fatal("object-info: expected a flush packet", "PROTOCOL_ERROR");
  return out;
}
