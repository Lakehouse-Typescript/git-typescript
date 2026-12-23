import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

/** The directory that a repository from this address goes to when nobody named one. */
export function directoryName(address: BStr, o: { bare?: boolean; bundle?: boolean } = {}): BStr {
  let rest = address.replace(/^.*?:\/\//, "");
  const host = /^[^/]*/.exec(rest)![0];
  rest = rest.slice(host.lastIndexOf("@") + 1);
  rest = rest.replace(/[/ \t-\r]+$/, "");
  if (rest.endsWith("/.git")) rest = rest.slice(0, -5).replace(/\/+$/, "");
  if (!rest.includes("/")) rest = rest.replace(/:[0-9]*$/, "");
  let name = rest.slice(Math.max(rest.lastIndexOf("/"), rest.lastIndexOf(":")) + 1);
  const ending = o.bundle ? ".bundle" : ".git";
  if (name.endsWith(ending)) name = name.slice(0, -ending.length);
  if (name === "") throw fatal("No directory name could be guessed.\nPlease specify a directory on the command line", "INVALID_ARGUMENT");
  if (o.bare) name += ".git";
  return name.replace(/[\x00-\x20]+/g, " ").replace(/^ | $/g, "");
}
