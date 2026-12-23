import type { Oid } from "../objects/hash.js";
import type { Pack } from "../objects/pack.js";
import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";

export interface ChoiceRules {
  /** Leave out objects that an alternate has. */
  local?: boolean;
  /** Leave out objects that are in some pack. */
  incremental?: boolean;
  /** Leave out objects of our packs that have a .keep file. */
  honorKeep?: boolean;
  /** Leave out objects of these packs of ours, named like "pack-1234.pack". */
  keep?: ReadonlySet<BStr>;
}

/** Whether objects that could go into a pack should, going by where they are already. */
export class Chooser {
  /** Whether anything at all can be left out. */
  readonly any: boolean;
  constructor(
    readonly repo: Repository,
    readonly rules: ChoiceRules,
  ) {
    const { odb } = repo;
    this.any = !!rules.incremental || (!!rules.local && odb.directories().length > 1) || ((!!rules.honorKeep || !!rules.keep?.size) && odb.packs().some((p) => this.keeps(p)));
  }

  /** Whether the rules put this pack out of bounds. */
  keeps(p: Pack): boolean {
    const { honorKeep, keep } = this.rules;
    return p.local && ((honorKeep === true && p.has("keep")) || (keep?.has(p.name + ".pack") ?? false));
  }

  wants(oid: Oid): boolean {
    if (!this.any) return true;
    const { local, incremental } = this.rules;
    for (const c of this.repo.odb.packedCopies(oid)) {
      if (incremental || (local && !c.pack.local) || this.keeps(c.pack)) return false;
    }
    if (local) for (const c of this.repo.odb.looseCopies(oid)) if (!c.local) return false;
    return true;
  }
}
