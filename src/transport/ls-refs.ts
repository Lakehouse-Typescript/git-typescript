import { isValidRefName } from "../refs/names.js";
import type { BStr } from "../util/bytes.js";
import { fatal, GitError } from "../util/errors.js";
import type { Channel } from "./channel.js";
import { checkServerOptions, introduce, type Party } from "./capability.js";
import { hungUp, PacketWriter } from "./pktline.js";
import { acceptPromisors, promisorReply } from "./promisor-accept.js";
import { parseRefLine, type Greeting, type RemoteRef } from "./remote-refs.js";

export interface ListOptions {
  /** Refs whose names do not start like this are of no interest. */
  prefixes?: readonly BStr[];
  serverOptions?: readonly BStr[] | undefined;
}

/** Ask a server for its refs, unless it has listed them already. */
export async function listRemoteRefs(at: Party, channel: Channel, greeting: Greeting, o: ListOptions = {}): Promise<RemoteRef[]> {
  const { ctx } = at;
  checkServerOptions(o.serverOptions, greeting, (s) => ctx.hint(s));
  if (greeting.version < 2) return greeting.refs;
  const { caps, algo } = greeting;
  if (!caps.has("ls-refs")) throw fatal("server doesn't support 'ls-refs'", "UNSUPPORTED");
  const w = new PacketWriter(channel.reader.trace);
  w.line("command=ls-refs\n");
  for (const c of introduce(at, greeting)) w.line(c);
  if (caps.has("object-format")) w.line(`object-format=${algo.name}`);
  const promisors = caps.get("promisor-remote");
  const reply = at.repo && promisors !== null ? promisorReply(acceptPromisors(at.repo, promisors)) : null;
  if (reply !== null) w.line(`promisor-remote=${reply}`);
  for (const s of o.serverOptions ?? []) w.line(`server-option=${s}`);
  w.mark("delim").line("peel\n").line("symrefs\n");
  if (caps.lists("ls-refs", "unborn")) w.line("unborn\n");
  for (const p of o.prefixes ?? []) w.line(`ref-prefix ${p}\n`);
  await channel.send(w.flush().take());
  const { reader } = channel;
  const refs: RemoteRef[] = [];
  for (;;) {
    const l = await reader.line().catch((e: unknown) => {
      throw e instanceof GitError && e.message === hungUp().message ? incomplete() : e;
    });
    if (l.text !== null) {
      const ref = parseRefLine(ctx, l.text, algo);
      if (ref.name === "HEAD" || isValidRefName(ref.name)) refs.push(ref);
      else ctx.warning(`remote advertised invalid ref name '${ref.name}', ignoring`);
    }
    else if (l.mark === "flush") return refs;
    else throw incomplete();
  }
}

const incomplete = (): GitError => fatal("expected flush after ref listing", "PROTOCOL_ERROR");
