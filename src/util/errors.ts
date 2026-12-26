/** Stable, machine-readable reasons. Messages may change, codes do not. */
export type GitErrorCode =
  | "FATAL"
  | "USAGE"
  | "NOT_A_REPOSITORY"
  | "UNSAFE_REPOSITORY"
  | "OBJECT_NOT_FOUND"
  | "OBJECT_CORRUPT"
  | "OBJECT_TYPE_MISMATCH"
  | "REF_NOT_FOUND"
  | "REF_INVALID"
  | "REF_CONFLICT"
  | "REVISION_NOT_FOUND"
  | "REVISION_AMBIGUOUS"
  | "INDEX_CORRUPT"
  | "INDEX_CONFLICT"
  | "LOCKED"
  | "ALREADY_EXISTS"
  | "IN_USE"
  | "NOT_MERGED"
  | "CONFIG_INVALID"
  | "CONFIG_NOT_FOUND"
  | "MERGE_CONFLICT"
  | "MERGE_FAILED"
  | "IN_PROGRESS"
  | "NOT_IN_PROGRESS"
  | "PATCH_REJECTED"
  | "INVALID_ENCODING"
  | "WOULD_OVERWRITE"
  | "NOTHING_TO_COMMIT"
  | "IDENTITY_MISSING"
  | "PATH_IGNORED"
  | "HOOK_REJECTED"
  | "REMOTE_ERROR"
  | "AUTH_REQUIRED"
  | "PUSH_REJECTED"
  | "NO_UPSTREAM"
  | "NO_REMOTE"
  | "PROTOCOL_ERROR"
  | "UNSUPPORTED"
  | "ABORTED"
  | "NOT_FOUND"
  | "INVALID_ARGUMENT";

export class GitError extends Error {
  override readonly name: string = "GitError";
  /** What `git` would exit with for this failure. */
  readonly exitCode: number;
  /** What went wrong underneath, shown as "error: ..." before the message. */
  readonly detail: string | null;
  /** What the user may do about it, shown as "hint: ..." after the message. */
  readonly advice: string | null;
  constructor(
    readonly code: GitErrorCode,
    message: string,
    options: { exitCode?: number; cause?: unknown; detail?: string; advice?: string | null } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.exitCode = options.exitCode ?? 128;
    this.detail = options.detail ?? null;
    this.advice = options.advice ?? null;
  }
}

/** Ends a command with a status and no further message. */
export class ExitError extends Error {
  override readonly name = "ExitError";
  constructor(readonly status: number) {
    super(`exit ${status}`);
  }
}

/** A failure that ends the command as "fatal: <message>" with status 128. */
export function fatal(message: string, code: GitErrorCode = "FATAL"): GitError {
  return new GitError(code, message);
}

/** A failed system call, one of `codes` when there are any. */
export function isErrno(e: unknown, ...codes: string[]): boolean {
  if (e instanceof GitError) return false;
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" && (codes.length ? codes.includes(c) : /^E[A-Z0-9]+$/.test(c));
}

/** File missing, or a parent of it is not a directory. */
export function isMissing(e: unknown): boolean {
  return isErrno(e, "ENOENT", "ENOTDIR");
}

const STRERROR: Record<string, string> = {
  ENOENT: "No such file or directory",
  ENOTDIR: "Not a directory",
  EISDIR: "Is a directory",
  EACCES: "Permission denied",
  EPERM: "Operation not permitted",
  EEXIST: "File exists",
  ENOTEMPTY: "Directory not empty",
  ENOSPC: "No space left on device",
  EROFS: "Read-only file system",
  ELOOP: "Too many levels of symbolic links",
  ENAMETOOLONG: "File name too long",
  EINVAL: "Invalid argument",
  EXDEV: "Invalid cross-device link",
  EMFILE: "Too many open files",
  EPIPE: "Broken pipe",
  EADDRINUSE: "Address already in use",
  ECONNREFUSED: "Connection refused",
  EBADF: "Bad file descriptor",
  EIO: "Input/output error",
  ENXIO: "No such device or address",
  ETXTBSY: "Text file busy",
  ENOEXEC: "Exec format error",
};

/** The C library's wording for a system error, as git prints it. */
export function strerror(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  if (typeof c === "string") return STRERROR[c] ?? c;
  return e instanceof Error ? e.message : String(e);
}

/** Whether only the step at hand failed, so that the command may go on. Wrong settings always end it. */
export const isStepError = (e: unknown, ...final: string[]): e is GitError => e instanceof GitError && e.code !== "CONFIG_INVALID" && !final.includes(e.code);
