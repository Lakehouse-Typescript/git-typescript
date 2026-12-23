import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { checkConnected } from "./connected.js";
import type { Channel } from "./channel.js";
import { agreeOnAbilities, fetchClassic } from "./fetch-classic.js";
import { FetchSession, type FetchPackOptions, type FetchPackResult, type Sought } from "./fetch-common.js";
import { fetchV2, type PackDownloader } from "./fetch-v2.js";
import { PacketWriter } from "./pktline.js";
import type { Greeting, RemoteRef } from "./remote-refs.js";
import { addShallow, newRoots } from "./shallow.js";

export type { FetchPackOptions, FetchPackResult, Sought } from "./fetch-common.js";

export interface FetchTask {
  /** The server's refs. */
  refs: readonly RemoteRef[];
  sought: Sought[];
  /** Get every ref. */
  all?: boolean;
  /** Gets the packs that the server keeps somewhere else. */
  download?: PackDownloader;
}

/** Get the objects behind refs of a server, and all that they need. */
export async function fetchPack(repo: Repository, channel: Channel, greeting: Greeting, task: FetchTask, o: FetchPackOptions): Promise<FetchPackResult> {
  const refs = task.refs.filter((r) => !isOwnBusiness(r.name)).sort(byName);
  const s = new FetchSession(repo, channel, greeting, withPeeled(refs), o);
  const v2 = greeting.version === 2;
  const can = v2 ? null : agreeOnAbilities(s);
  if (!v2) s.serverShallow = greeting.shallow;
  const allowAny = v2 || greeting.caps.has("allow-tip-sha1-in-want") || greeting.caps.has("allow-reachable-sha1-in-want");
  s.markComplete(s.advertised);
  const chosen = s.choose(refs, task.sought, { all: !!task.all, allowAny });
  s.chosen = chosen;
  if (s.allHere(chosen)) {
    if (!v2 && !channel.stateless) await channel.send(new PacketWriter(channel.reader.trace).flush().take());
    return { refs: chosen, packs: [], connected: false };
  }
  const wants = s.deepen || o.refetch ? chosen : chosen.filter((r) => !s.isComplete(r.oid));
  if (can) await fetchClassic(s, wants, can);
  else await fetchV2(s, wants, task.download ?? refuse);
  if (s.shallow) {
    s.connected = await checkConnected(repo, chosen.map((r) => r.oid), { fresh: true, shallowFile: s.shallow.path });
    if (!s.connected) {
      repo.ctx.error("remote did not send all necessary objects");
      s.shallow.abort();
      return { refs: chosen, packs: s.packs, connected: false, failed: true };
    }
  }
  settleShallow(s, task.sought);
  return { refs: chosen, packs: s.packs, connected: s.connected };
}

const refuse: PackDownloader = () => Promise.reject(fatal("cannot get packs from other addresses", "UNSUPPORTED"));

const byName = (a: RemoteRef, b: RemoteRef): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** What tags point at counts as advertised too. */
function withPeeled(refs: readonly RemoteRef[]): readonly RemoteRef[] {
  if (!refs.some((r) => r.peeled)) return refs;
  return refs.flatMap((r) => (r.peeled ? [r, { name: `${r.name}^{}`, oid: r.peeled }] : [r])).sort(byName);
}

/** Entries of an advertisement that are no refs one could fetch. */
function isOwnBusiness(name: BStr): boolean {
  return name === ".have" || name === "capabilities^{}";
}

/** Bring our ends of history in line with what we got. */
function settleShallow(s: FetchSession, sought: Sought[]): void {
  const { repo, o } = s;
  if (s.shallow) {
    s.shallow.commit();
    return;
  }
  const theirs = s.serverShallow;
  if (!theirs.length) return;
  if (o.rejectShallow) throw fatal("source repository is shallow, reject to clone.", "REMOTE_ERROR");
  if (o.cloning) {
    addShallow(repo, theirs.filter((c) => repo.odb.has(c, true)));
    return;
  }
  const roots = newRoots(repo, sought.filter((x) => x.status === "found"), (x) => x.oid, theirs);
  if (o.updateShallow) {
    addShallow(repo, [...new Set([...roots.values()].flat())]);
    return;
  }
  for (const x of roots.keys()) x.status = "shallow";
}

export function sought(name: BStr, oid: Oid, exact = false): Sought {
  return { name, oid, exact, status: "missing" };
}
