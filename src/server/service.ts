import type { Context } from "../context.js";
import type { ByteSource } from "../platform/types.js";
import { pathTrusted } from "../setup.js";
import type { Repository } from "../repository.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import type { Link, Service } from "../transport/connect.js";
import { fetchPromised } from "../transport/lazy-fetch.js";
import { Pipe } from "../transport/pipe.js";
import { hungUp, PacketReader, PacketWriter } from "../transport/pktline.js";
import { asChild } from "../transport/take-pack.js";
import { unbin, type BStr } from "../util/bytes.js";
import { Input, type Output } from "../util/io.js";
import { requestedVersion } from "./protocol.js";
import { openServed } from "./served-repo.js";
import { streamWire, type Wire } from "./wire.js";

/** Run a service for the client at the other end of a wire. The environment says which protocol it wants. */
export async function runService(ctx: Context, service: Service, dir: BStr, wire: Wire, o: { strict?: boolean } = {}): Promise<void> {
  const version = requestedVersion(ctx);
  if (service === "git-upload-pack") {
    const { uploadPack } = await import("./upload-pack.js");
    await uploadPack(openForFetch(ctx, dir, o.strict), wire, { version });
  } else if (service === "git-receive-pack") {
    const { receivePack } = await import("./receive-pack.js");
    await receivePack(openServed(ctx, dir, o), wire, { version: version === 1 ? 1 : 0 });
  } else {
    const { serveArchive } = await import("../archive/remote.js");
    await serveArchive(ctx.derive({ stdin: Input.fromBytes(await oneRequest(wire.source)), stdout: wireOutput(wire) }), [dir]);
    await wire.flush();
  }
}

/** Open a repository that others fetch from. Everybody may do that, so nothing that it configures is run. */
export function openForFetch(ctx: Context, dir: BStr, strict = false): Repository {
  const repo = openServed(ctx, dir, { strict, anyOwner: true });
  if (ctx.env["GIT_NO_LAZY_FETCH"] === undefined && !pathTrusted(ctx, "uploadpack.lazyfetchtrusted", repo.gitDir)) {
    repo.ctx.env["GIT_NO_LAZY_FETCH"] = "1";
    // Tell the client why objects are missing.
    repo.promisorFetch = fetchPromised;
  }
  return repo;
}

/** Talk to a service that runs in this program. */
export function serveHere(ctx: Context, service: Service, dir: BStr, version: number): Link {
  const env = { ...ctx.env };
  for (const k of LOCAL_ENV) delete env[k];
  if (version > 0) env["GIT_PROTOCOL"] = `version=${version}`;
  const sink = new Pipe();
  const source = new Pipe();
  const server = ctx.derive({ env, onProgress: null });
  const done = asChild(server, [service, dir], async () => {
    await runService(server, service, dir, streamWire(sink, source));
    return true;
  }).finally(() => source.end());
  done.catch(() => {});
  return {
    source,
    sink,
    close: async () => {
      await sink.end();
      source.close();
      return (await done) ? 0 : 128;
    },
  };
}

/** Packets up to the first flush, which is all that some services want to know. */
async function oneRequest(source: ByteSource): Promise<Uint8Array> {
  const reader = new PacketReader(source, null);
  const w = new PacketWriter(null);
  for (;;) {
    const p = await reader.read();
    if (p === null) throw hungUp();
    if (typeof p === "string") return w.flush().take();
    w.data(p);
  }
}

export function wireOutput(w: Wire): Output {
  return { isTTY: false, fd: null, write: (data) => w.write(typeof data === "string" ? unbin(data) : data.slice()), flush: () => void w.flush() };
}
