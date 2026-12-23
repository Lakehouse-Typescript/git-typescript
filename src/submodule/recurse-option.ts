import type { Options } from "../cli/options.js";
import { parseBool } from "../config/config.js";
import type { Repository } from "../repository.js";
import { fatal } from "../util/errors.js";

/** `--recurse-submodules` of the commands that change files: `wt.recurse = option.on(repo)`. */
export class RecurseOption {
  private asked: boolean | null = null;

  declare(o: Options, value = "checkout"): Options {
    return o.opt("recurse-submodules", value, "control recursive updating of submodules", (v, no) => {
      const b = no ? false : v === null ? true : parseBool(v);
      if (b === null) throw fatal(`bad recurse-submodules argument: ${v}`);
      this.asked = b;
    });
  }
  on(repo: Repository): boolean {
    const usual = repo.config.bool("submodule.recurse", false);
    return this.asked ?? usual;
  }
}
