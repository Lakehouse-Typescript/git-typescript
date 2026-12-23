import type { Context } from "../context.js";
import { inputSource } from "../server/wire.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { preferredVersion, type Service } from "./connect.js";
import { HttpChannel, versionOf } from "./http-service.js";
import type { HttpTransport } from "./http.js";
import { PacketReader, PacketWriter } from "./pktline.js";

/** Carry requests from standard input to a service, and the answers back. False when the server does not speak the version of the protocol that this takes. */
export async function relayRequests(ctx: Context, http: HttpTransport, service: BStr): Promise<boolean> {
  if (service === "git-receive-pack") return false;
  const archive = service === "git-upload-archive";
  const version = preferredVersion(ctx, http.by.config);
  const found = await http.at.discover((archive ? "git-upload-pack" : service) as Service, version);
  if ((await versionOf(found)) < 2) return false;
  ctx.out("\n");
  if (!archive) ctx.out(bin(found.body));
  ctx.stdout.flush();
  const channel = new HttpChannel(http.at, service as Service, version, found.body, null);
  if (!archive) channel.speak(2, null);
  const input = new PacketReader(inputSource(ctx.stdin));
  input.errPackets = false;
  for (;;) {
    let p = await input.read();
    if (p === null) return true;
    const sink = await channel.open();
    const w = new PacketWriter();
    for (; ; p = await input.read()) {
      if (p === null) throw fatal("unexpected EOF when reading from parent process", "PROTOCOL_ERROR");
      await sink.write((typeof p === "string" ? w.mark(p) : w.data(p)).take());
      if (p === "flush") break;
    }
    await sink.end();
    const answer = channel.reader.rest();
    for (let b = await answer.read(); b !== null; b = await answer.read()) ctx.stdout.write(b);
    if (!archive) ctx.stdout.write(w.mark("end").take());
    ctx.stdout.flush();
  }
}
