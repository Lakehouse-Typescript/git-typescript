import { GitError } from "./util/errors.js";

export { GitError, type GitErrorCode } from "./util/errors.js";
export { GitCommandError, RefsRejectedError } from "./api/command-error.js";

/** Match GitError and optionally narrow its code. */
export function isGitError<Code extends GitError["code"]>(
  error: unknown, code: Code, ...others: Code[]
): error is GitError & { readonly code: Code };
export function isGitError(
  error: unknown, ...codes: GitError["code"][]
): error is GitError;
export function isGitError(
  error: unknown, ...codes: GitError["code"][]
): error is GitError {
  return error instanceof GitError &&
    (codes.length === 0 || codes.includes(error.code));
}
