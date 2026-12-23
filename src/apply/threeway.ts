import { conflictStyle } from "../merge/options.js";
import { FileMerger, MergeFailure } from "../merge/driver.js";
import type { Oid } from "../objects/hash.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import type { Applier, Task } from "./engine.js";

/** Merging what a patch does into a file that has moved on. */

export interface ThreeWayResult {
  text: BStr;
  /** Blobs of the three sides when conflicts are left. */
  stages: (Oid | null)[] | null;
}

/**
 * Apply the patch to the blob it was made for and merge that with the file.
 * `present` fetches the content of a file that the patch would create anew.
 */
export function mergeInstead(a: Applier, t: Task, current: BStr, present: () => BStr | null): ThreeWayResult | null {
  const { patch: p } = t;
  const repo = a.repo!;
  const name = p.newName ?? p.oldName!;
  const base = p.isNew ? repo.odb.write("blob", new Uint8Array(0)) : a.blob(p.oldOid);
  if (base === null || !repo.odb.has(base)) {
    a.error("repository lacks the necessary blob to perform 3-way merge.");
    return null;
  }
  if (t.collides) a.say("Performing three-way merge...");
  const before = repo.odb.read(base, "blob").data;
  const after = a.applyTo(bin(before), p);
  if (after === null) return null;
  const ours = p.isNew ? present() : current;
  if (ours === null) {
    a.error(`cannot read the current contents of '${name}'`);
    return null;
  }
  const write = (text: BStr): Oid => repo.odb.write("blob", unbin(text));
  const [ourId, theirId] = [write(ours), write(after)];
  const result = (): { text: BStr; clean: boolean } | null => {
    // Nothing to merge when one side did not change.
    if (base === ourId || ourId === theirId) return { text: after, clean: true };
    if (base === theirId) return { text: ours, clean: true };
    try {
      const r = new FileMerger(repo).merge(before, unbin(ours), unbin(after), {
        path: name, labels: { base: "base", ours: "ours", theirs: "theirs" }, style: conflictStyle(repo.config), favor: a.opts.favor,
      });
      if (r.status === "binary") a.warning(`Cannot merge binary files: ${name} (ours vs. theirs)`);
      return { text: bin(r.text), clean: r.status === "clean" };
    } catch (e) {
      if (!(e instanceof MergeFailure)) throw e;
      return null;
    }
  };
  const r = result();
  if (!r) {
    a.say("Failed to perform three-way merge...");
    return null;
  }
  a.say(`Applied patch to '${name}' ${r.clean ? "cleanly" : "with conflicts"}.`);
  return { text: r.text, stages: r.clean ? null : [p.isNew ? null : base, ourId, theirId] };
}
