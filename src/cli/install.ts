import type { Context } from "../context.js";
import type { BStr } from "../util/bytes.js";
import { dirname } from "../util/paths.js";

/** Where the package keeps its own programs; set by the entry point. */
export const install = { execPath: "" as BStr };

export function execPath(ctx: Context): BStr {
  return ctx.env["GIT_EXEC_PATH"] || install.execPath;
}

/** Files every new repository starts with; null when the package is not on disk. */
export function defaultTemplateDir(ctx: Context): BStr | null {
  if (install.execPath === "") return null;
  void ctx;
  return `${dirname(install.execPath)}/templates`;
}
