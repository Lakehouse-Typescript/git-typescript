import { fileURLToPath } from "node:url";
import { install } from "./cli/main.js";
import { envBytes } from "./cli/node.js";
import { nodePlatform } from "./platform/node.js";
import { Git, type CloneOptions, type GitOptions, type InitOptions } from "./api/git.js";
import type { Repo } from "./api/repo.js";
import { fromText } from "./util/bytes.js";

/** git in TypeScript, for Node.js. Browsers and other runtimes: import from "git-typescript/browser". */

export { Git, GitCommandError, type CloneOptions, type GitOptions, type InitOptions, type RunOptions } from "./api/git.js";
export { Repo, type CommitOptions, type DiffRequest, type FetchOptions, type LogOptions, type MergeOptions, type PushOptions } from "./api/repo.js";
export type * from "./api/types.js";
export type { HttpHandler, HttpHandlerOptions } from "./server/http-handler.js";
export { GitError, type GitErrorCode } from "./util/errors.js";
export { MemoryFileSystem } from "./platform/memory-fs.js";
export { nodePlatform } from "./platform/node.js";
export { nodeListener } from "./platform/node-server.js";
export { portablePlatform, type PortableOptions } from "./platform/portable.js";
export type { FileSystem, Network, Platform } from "./platform/types.js";
export { PACKAGE_VERSION, GIT_VERSION } from "./version.js";

// Hooks and aliases that call "git" get this package.
install.execPath ||= fromText(fileURLToPath(new URL("../libexec", import.meta.url)));

/** A `Git` bound to this process: its directory, environment, files and network. */
export function createGit(options: GitOptions = {}): Git {
  return new Git(nodePlatform, { cwd: process.cwd(), ...options }, () => envBytes(process.env));
}
/** Open the repository that contains `path`. */
export function open(path = ".", options?: GitOptions): Promise<Repo> {
  return createGit(options).open(path);
}
export function init(path = ".", options?: InitOptions & { git?: GitOptions }): Promise<Repo> {
  return createGit(options?.git).init(path, options);
}
export function clone(url: string, path: string, options?: CloneOptions & { git?: GitOptions }): Promise<Repo> {
  return createGit(options?.git).clone(url, path, options);
}
