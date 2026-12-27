import { GitError } from "../util/errors.js";

/**
 * A path as it is written on disk, or everything that a pattern of git matches: `{ pathspec: "*.ts" }`,
 * `{ pathspec: ":(exclude)vendor" }`.
 */
export type PathArgument = string | { readonly pathspec: string };
/** One or more paths, relative to the directory that the repository was opened in. */
export type Paths = PathArgument | readonly PathArgument[];

export const list = <T extends string>(v: T | readonly T[] | null | undefined): T[] => (v === undefined || v === null ? [] : typeof v === "string" ? [v] : [...v]);

export function when(d: Date | string): string {
  if (typeof d === "string") return d;
  const time = d.getTime();
  if (!Number.isFinite(time)) throw new GitError("INVALID_ARGUMENT", "expected a valid date");
  return `@${Math.floor(time / 1000)}`;
}

/** Git reads these counts as signed integers. A negative limit would select all history. */
export function count(name: string, value: number, min = 0): number {
  if (!Number.isInteger(value) || value < min || value > 0x7fffffff) {
    throw new GitError("INVALID_ARGUMENT", `${name} must be an integer from ${min} to 2147483647`);
  }
  return value;
}

/** An explicit selection must survive the trip through Git's argument list. */
export function nonempty(what: string, value: string): string {
  if (typeof value !== "string" || !value) throw new GitError("INVALID_ARGUMENT", `${what} cannot be empty`);
  if (value.includes("\0")) throw new GitError("INVALID_ARGUMENT", `${what} cannot contain NUL bytes`);
  return value;
}

/** Values that stand where git also looks for options. None may turn into one. */
export function plain(what: string, v: string | readonly string[] | undefined): string[] {
  if (v === undefined) return [];
  const all = list(v);
  // An omitted argument can select the upstream or the default push destination.
  if (!all.length) throw new GitError("INVALID_ARGUMENT", `expected at least one value for ${what}`);
  for (const x of all) {
    nonempty(what, x);
    if (x.startsWith("-") && x !== "-") throw new GitError("INVALID_ARGUMENT", `${what} cannot start with a dash: ${x}`);
  }
  return all;
}

/** The caller chooses literal names or Git patterns per argument, independently of shell defaults. */
export const PATH_ENV = {
  GIT_LITERAL_PATHSPECS: undefined,
  GIT_GLOB_PATHSPECS: undefined,
  GIT_NOGLOB_PATHSPECS: undefined,
  GIT_ICASE_PATHSPECS: undefined,
};

/** Paths the way git reads them where it takes patterns. */
export function pathspecs(p: Paths | undefined): string[] {
  if (p === undefined) return [];
  const paths: readonly PathArgument[] = Array.isArray(p) ? p : [p as PathArgument];
  // Dropping an explicit empty selection would let commands like clean act on every file.
  if (paths.length === 0) throw new GitError("INVALID_ARGUMENT", "paths must contain at least one path");
  return Array.from(paths, (x) => {
    const path = nonempty("a path", typeof x === "string" ? x : x?.pathspec);
    return typeof x === "string" && /^:|[*?[\\]/.test(path) ? `:(literal)${path}` : path;
  });
}
/** `-- path...`, or nothing without paths. */
export function only(p: Paths | undefined): string[] {
  const all = pathspecs(p);
  return all.length ? ["--", ...all] : [];
}
