import { Files } from "./api/files.js";
import { Git, type GitOptions } from "./api/git.js";
import { fetchNetwork, type FetchNetworkOptions } from "./platform/fetch-net.js";
import { IndexedDbStore } from "./platform/idb-store.js";
import { MemoryFileSystem } from "./platform/memory-fs.js";
import { portablePlatform } from "./platform/portable.js";

/** git in TypeScript for browsers, workers and other runtimes that offer only web APIs. */

export type { PathArgument, Paths } from "./api/args.js";
export { GitCommandError, RefsRejectedError } from "./api/command-error.js";
export { Git, type CloneOptions, type GitOptions, type InitOptions, type RunOptions, type Stoppable } from "./api/git.js";
export { Repo } from "./api/repo.js";
export type * from "./api/options.js";
export { Files, type FileInfo } from "./api/files.js";
export type * from "./api/types.js";
export type * from "./api/http.js";
export type * from "./api/callbacks.js";
export { GitError, type GitErrorCode } from "./util/errors.js";
export { MemoryFileSystem, type FsChange } from "./platform/memory-fs.js";
export { IndexedDbStore } from "./platform/idb-store.js";
export { fetchNetwork, type FetchNetworkOptions } from "./platform/fetch-net.js";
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

export interface BrowserGitOptions extends GitOptions {
  /** Keep the files in IndexedDB under this name. Without it they live as long as the page. */
  store?: string | undefined;
  /** Files to use instead of a new in-memory file system. */
  fs?: MemoryFileSystem | undefined;
  network?: FetchNetworkOptions | undefined;
}
export interface BrowserGit extends Git {
  readonly files: Files;
  /** Resolves once everything written so far is stored. */
  flush(): Promise<void>;
}

/** A `Git` with its own files, reaching other repositories through `fetch`. */
export async function createGit(options: BrowserGitOptions = {}): Promise<BrowserGit> {
  const { store: name, fs: given, network, ...rest } = options;
  const system = given ?? new MemoryFileSystem();
  const store = name === undefined ? null : await IndexedDbStore.attach(system, name);
  const git = new Git(portablePlatform({ fs: system, network: fetchNetwork(network) }), { ...rest, cwd: rest.cwd ?? "/" }, () => ({ HOME: "/", GIT_CONFIG_NOSYSTEM: "1", TZ: Intl.DateTimeFormat().resolvedOptions().timeZone }));
  return Object.assign(git, { files: new Files(system, rest.cwd), flush: () => store?.flush() ?? Promise.resolve() });
}
