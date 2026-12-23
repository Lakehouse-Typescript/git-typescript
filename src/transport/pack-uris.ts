import { HttpClient, HttpFailure } from "../http/client.js";
import { Download, downloadFailed } from "../http/pack-download.js";
import type { Oid } from "../objects/hash.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { transportAllowed } from "./allow.js";
import type { FetchSession } from "./fetch-common.js";
import { asChild } from "./take-pack.js";

export interface PackAddress {
  checksum: Oid;
  url: BStr;
}

/** Get the packs that a server refers to instead of sending their objects. */
export async function fetchPackUris(s: FetchSession, packs: readonly PackAddress[]): Promise<void> {
  const { repo } = s;
  const { trace } = repo.ctx;
  trace.enter("fetch-pack", "packfile-uris");
  trace.data("fetch-pack", "packfile-uris/count", packs.length);
  for (const p of packs) await fetchOne(s, p);
  trace.leave("fetch-pack", "packfile-uris");
}

async function fetchOne(s: FetchSession, { checksum, url }: PackAddress): Promise<void> {
  const { repo } = s;
  const { ctx, config, odb } = repo;
  const args = s.plan(null, undefined).argv.slice(1).map((a) => `--index-pack-arg=${a}`);
  const got = await asChild(ctx, ["git", "http-fetch", `--packfile=${checksum}`, ...args, url], async () => {
    const client = new HttpClient(ctx, config, url, { allowed: (scheme) => transportAllowed(ctx, config, scheme, false) });
    let file: Download;
    try {
      file = await Download.start(ctx, client, url, `${odb.dir}/pack/pack-${checksum}.pack.temp`);
    } catch (e) {
      throw e instanceof HttpFailure ? downloadFailed(ctx, url, e) : e;
    } finally {
      client.close();
    }
    try {
      const pack = await s.receiveApart(file.source());
      if (!pack) throw fatal("finish_http_pack_request gave result -1", "REMOTE_ERROR");
      return pack;
    } finally {
      file.discard();
    }
  });
  if (!got) throw fatal("fetch-pack: expected pack or keep then TAB at start of http-fetch output", "REMOTE_ERROR");
  if (got.pack !== checksum) throw fatal(`fetch-pack: pack downloaded from ${url} does not match expected hash ${checksum}`, "REMOTE_ERROR");
}
