import type { Repository } from "../repository.js";
import type { BStr } from "../util/bytes.js";
import { pending } from "../util/pending.js";

/** The editor to use, or null when the terminal cannot show one. */
export function editorCommand(_repo: Repository, _which: "editor" | "sequence" = "editor"): BStr | null {
  return pending("the editor");
}
/** Let the user edit a file and return its new text. Throws when the editor fails. */
export function launchEditor(_repo: Repository, _path: BStr, _o: { which?: "editor" | "sequence"; env?: Record<string, BStr> } = {}): BStr {
  return pending("the editor");
}
