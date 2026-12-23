import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { inputSource } from "../server/wire.js";
import { checkConnected } from "../transport/connected.js";
import { asChild, readFsckSettings, takePack } from "../transport/take-pack.js";
import { EMPTY, type BStr } from "../util/bytes.js";
import type { FsckOptions } from "../objects/fsck.js";
import type { Bundle, BundleHeader } from "./header.js";

/** What a repository lacks to make use of a bundle. */
export type Lack = { missing: Oid[] } | "history";

export async function findLack(repo: Repository, header: BundleHeader): Promise<Lack | null> {
  const { needs } = header;
  if (!needs.length) return null;
  const missing = needs.filter((x) => !repo.odb.has(x, true));
  if (missing.length) return { missing };
  return (await checkConnected(repo, needs, { quiet: true })) ? null : "history";
}

/** Tell the user about it. */
export function reportLack(repo: Repository, lack: Lack): void {
  const { ctx } = repo;
  if (lack === "history") ctx.error("some prerequisite commits exist in the object store, but are not connected to the repository's history");
  else ctx.err(`error: Repository lacks these prerequisite commits:\n${lack.missing.map((x) => `error: ${x} \n`).join("")}`);
}

type FsckChoice = { text: BStr; load(): FsckOptions };

/** How the user wants objects from elsewhere to be checked, if at all. */
export function fsckOnFetch(repo: Repository): FsckChoice | null {
  const { config } = repo;
  return (config.bool("fetch.fsckobjects") ?? config.bool("transfer.fsckobjects")) ? readFsckSettings(repo, "fetch") : null;
}

export interface UnpackBundleOptions {
  /** Show progress, the reception under this title. */
  progress?: BStr | null;
  fsck?: FsckChoice | null;
  /** Say nothing when objects are missing that the bundle needs. */
  maybe?: boolean;
}

/** Take the objects of a bundle. False when something is wrong, which has been reported. */
export async function unpackBundle(repo: Repository, bundle: Bundle, o: UnpackBundleOptions = {}): Promise<boolean> {
  const { header } = bundle;
  const lack = await findLack(repo, header);
  if (lack) {
    if (!o.maybe) reportLack(repo, lack);
    return false;
  }
  const argv = ["git", "index-pack", "--fix-thin", "--stdin"];
  if (header.filter) argv.push("--promisor=from-bundle");
  if (o.progress != null) argv.push("-v", ...(o.progress === RECEIVING ? [] : ["--progress-title", o.progress]));
  if (o.fsck) argv.push(`--fsck-objects${o.fsck.text}`);
  const options = { fixThin: true, ...(header.filter ? { promisor: "from-bundle\n" } : {}), ...(o.fsck ? { fsck: o.fsck.load() } : {}) };
  const titles = o.progress == null ? { receiving: null, resolving: null } : { receiving: o.progress, resolving: "Resolving deltas" };
  const got = await asChild(repo.ctx, argv, () => takePack(repo, EMPTY, inputSource(bundle.rest), options, titles));
  repo.odb.refresh();
  if (!got) repo.ctx.error("index-pack died");
  return got !== null;
}

export const RECEIVING = "Receiving objects";
