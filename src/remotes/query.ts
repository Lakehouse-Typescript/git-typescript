import type { Repository } from "../repository.js";
import type { RemoteRef } from "../transport/remote-refs.js";
import { remotesOf, type Remote } from "../transport/remote.js";
import { openTransport, using } from "../transport/transport.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/** A remote by name or address. */
export function remoteNamed(repo: Repository, name: BStr): Remote {
  const r = remotesOf(repo).get(name);
  if (!r) throw fatal(`Not a valid remote name: '${name}'`, "NOT_FOUND");
  return r;
}

/** Ask a remote for its refs. */
export async function fetchRefs(repo: Repository, name: BStr): Promise<RemoteRef[]> {
  const { ctx, config } = repo;
  const remote = remoteNamed(repo, name);
  const t = openTransport({ ctx, config, repo }, remote, remote.urls[0] ?? name, { who: "git", uploadPack: remote.uploadPack ?? undefined });
  return using(t, () => t.listRefs());
}

/** A ref the way listings show it. */
export function shortRef(name: BStr): BStr {
  return name.startsWith("refs/heads/") ? name.slice(11) : name;
}
