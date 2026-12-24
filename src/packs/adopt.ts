import type { Oid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { finish } from "../util/steps.js";
import { listObjects } from "../revision/objects.js";
import { writePackFiles } from "./output.js";
import { PackPlan } from "./plan.js";
import { PackWriter, writingOrder } from "./write.js";

/**
 * Objects from a promisor remote may refer to objects made here. Since nobody walks
 * past promised objects, those of ours would seem unreachable, so they (and what they
 * lead to) are put into a pack that counts as coming from the promisor as well.
 */
export function adoptReferenced(repo: Repository, referenced: Iterable<Oid>): Oid | null {
  const { odb, ctx } = repo;
  odb.refresh();
  const packs = odb.packs().filter((p) => p.has("promisor"));
  const promised = (oid: Oid): boolean => packs.some((p) => p.index.find(oid) >= 0);
  const include: Oid[] = [];
  for (const oid of referenced) if (!promised(oid) && odb.has(oid, true)) include.push(oid);
  if (include.length === 0) return null;
  const { fetchMissing } = odb.options;
  odb.options.fetchMissing = undefined;
  try {
    const plan = new PackPlan(repo);
    const want = (oid: Oid): boolean => !promised(oid) && odb.has(oid, true);
    for (const o of listObjects(repo, { include, want, checkBlobs: true, missing: () => true })) plan.add(o.oid, o.type, o.path);
    if (plan.items.length === 0) return null;
    finish(plan.examine());
    finish(plan.compress());
    const [name] = writePackFiles(repo, new PackWriter(repo), writingOrder(plan.items), {
      base: repo.objectDir + "/pack/pack",
      reverse: repo.config.bool("pack.writereverseindex", true),
      onPack: (path) => ctx.fs.writeFile(path + ".promisor", new Uint8Array(0), { mode: 0o600 }),
    });
    odb.refresh();
    return name!;
  } finally {
    odb.options.fetchMissing = fetchMissing;
  }
}
