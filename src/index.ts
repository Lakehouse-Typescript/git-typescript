/// <reference types="node" preserve="true" />

import path from "node:path";
import { fileURLToPath } from "node:url";
import { install } from "./cli/main.js";
import { envBytes } from "./cli/node.js";
import { nodePlatform } from "./platform/node.js";
import { NodeThreads } from "./platform/node-threads.js";
import { Git, type CloneOptions, type GitOptions, type InitOptions } from "./api/git.js";
import type { Repo } from "./api/repo.js";
import { fromText } from "./util/bytes.js";

/** git in TypeScript, for Node.js. Browsers and other runtimes: import from "git-typescript/browser". */

export type { PathArgument, Paths } from "./api/args.js";
export { GitCommandError, RefsRejectedError } from "./api/command-error.js";
export { Git, type CloneOptions, type GitOptions, type InitOptions, type RunOptions, type Stoppable } from "./api/git.js";
export { Repo } from "./api/repo.js";
export type * from "./api/options.js";
export type * from "./api/types.js";
export type * from "./api/http.js";
export type * from "./api/callbacks.js";
export { GitError, type GitErrorCode } from "./util/errors.js";
export { MemoryFileSystem, type FsChange } from "./platform/memory-fs.js";
export { nodePlatform } from "./platform/node.js";
export { nodeListener } from "./platform/node-server.js";
export { portablePlatform, type PortableOptions } from "./platform/portable.js";
export type {
  FileSystem,
  Network,
  Platform,
  Stat,
  OpenFlags,
  DirEntry,
  HttpRequest,
  HttpResponse,
  Connection,
  Duplex,
  Listener,
} from "./platform/types.js";
export { PACKAGE_VERSION, GIT_VERSION } from "./version.js";

// Hooks and aliases that call "git" get this package.
install.execPath ||= fromText(fileURLToPath(new URL("../libexec", import.meta.url)));

export interface NodeGitOptions extends GitOptions {
  /**
   * Run commands and answer requests in up to this many worker threads, which keeps the calling thread free.
   * They start when there is work, and an idle one never keeps the program alive. 0, the default, works without.
   */
  threads?: number | undefined;
}

/** A `Git` bound to this process: its directory, environment, files and network. */
export function createGit(options: NodeGitOptions = {}): Git {
  const { threads = 0, cwd = ".", ...rest } = options;
  if (!Number.isInteger(threads) || threads < 0) throw new RangeError(`threads must be a whole number, not ${threads}`);
  return new Git(nodePlatform, { ...rest, cwd: path.resolve(cwd) }, () => envBytes(process.env), threads === 0 ? null : new NodeThreads(threads));
}
/** Open the repository that contains `path`. */
export function open(path = ".", options?: NodeGitOptions): Promise<Repo> {
  return createGit(options).open(path);
}
/** Create a repository. The options of `createGit` go along with those of `init`. */
export function init(path = ".", options: InitOptions & NodeGitOptions = {}): Promise<Repo> {
  const { bare, initialBranch, objectFormat, refFormat, template, ...rest } = options;
  return createGit(rest).init(path, { bare, initialBranch, objectFormat, refFormat, template });
}
/** Copy a repository. The options of `createGit` go along with those of `clone`. */
export function clone(url: string, path: string, options: CloneOptions & NodeGitOptions = {}): Promise<Repo> {
  const { branch, bare, mirror, depth, singleBranch, noCheckout, recurseSubmodules, filter, origin, signal, ...rest } = options;
  return createGit(rest).clone(url, path, { branch, bare, mirror, depth, singleBranch, noCheckout, recurseSubmodules, filter, origin, signal });
}
export { isGitError } from "./error-catalog.js";
