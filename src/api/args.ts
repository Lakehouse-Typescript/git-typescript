import { GitError } from "../util/errors.js";

/**
 * A path as it is written on disk, or everything that a pattern of git matches: `{ pathspec: "*.ts" }`,
 * `{ pathspec: ":(exclude)vendor" }`.
 */
export type PathArgument = string | { readonly pathspec: string };
/** One or more paths, relative to the directory that the repository was opened in. */
export type Paths = PathArgument | readonly PathArgument[];

export const list = <T extends string>(v: T | readonly T[] | null | undefined): T[] => (v === undefined || v === null ? [] : typeof v === "string" ? [v] : [...v]);

export const when = (d: Date | string): string => (typeof d === "string" ? d : `@${Math.floor(d.getTime() / 1000)}`);

/** Values that stand where git also looks for options. None may turn into one. */
export function plain(what: string, v: string | readonly string[] | undefined): string[] {
  const all = list(v);
  for (const x of all) if (x.startsWith("-") && x !== "-") throw new GitError("INVALID_ARGUMENT", `${what} cannot start with a dash: ${x}`);
  return all;
}

const single = (p: Paths | undefined): PathArgument[] => (p === undefined ? [] : Array.isArray(p) ? [...(p as readonly PathArgument[])] : [p as PathArgument]);

/** Paths the way git reads them where it takes patterns. */
export function pathspecs(p: Paths | undefined): string[] {
  return single(p).map((x) => (typeof x !== "string" ? x.pathspec : /^:|[*?[\\]/.test(x) ? `:(literal)${x}` : x));
}
/** `-- path...`, or nothing without paths. */
export function only(p: Paths | undefined): string[] {
  const all = pathspecs(p);
  return all.length ? ["--", ...all] : [];
}
