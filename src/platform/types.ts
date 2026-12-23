import type { BStr } from "../util/bytes.js";

/**
 * Everything the library needs from its surroundings. The core is synchronous:
 * local git work is thousands of tiny file operations, and awaiting each one
 * costs far more than the work itself. Network code is asynchronous.
 */

export interface Stat {
  /** Full st_mode including the file type bits. */
  mode: number;
  size: number;
  mtimeSec: number;
  mtimeNsec: number;
  ctimeSec: number;
  ctimeNsec: number;
  dev: number;
  ino: number;
  uid: number;
  gid: number;
  nlink: number;
  /** Space taken on disk in units of 512 bytes, where the system tells. */
  blocks?: number;
}

export const S_IFMT = 0o170000;
export const S_IFREG = 0o100000;
export const S_IFDIR = 0o040000;
export const S_IFLNK = 0o120000;
export const S_IFGITLINK = 0o160000;

export const isReg = (mode: number): boolean => (mode & S_IFMT) === S_IFREG;
export const isDir = (mode: number): boolean => (mode & S_IFMT) === S_IFDIR;
export const isLnk = (mode: number): boolean => (mode & S_IFMT) === S_IFLNK;
export const isGitlink = (mode: number): boolean => (mode & S_IFMT) === S_IFGITLINK;

export type EntryKind = "file" | "dir" | "symlink" | "other";
export interface DirEntry {
  name: BStr;
  kind: EntryKind;
}

export type OpenFlags = "r" | "r+" | "w" | "wx" | "wx+" | "a" | "a+";

/** Synchronous, POSIX-like. Paths are byte strings. Errors carry a `code` such as "ENOENT". */
export interface FileSystem {
  stat(path: BStr): Stat | null;
  lstat(path: BStr): Stat | null;
  readFile(path: BStr): Uint8Array;
  writeFile(path: BStr, data: Uint8Array, opts?: { flag?: OpenFlags; mode?: number }): void;
  readdir(path: BStr): DirEntry[];
  mkdir(path: BStr, mode?: number): void;
  rmdir(path: BStr): void;
  unlink(path: BStr): void;
  rename(from: BStr, to: BStr): void;
  link(existing: BStr, path: BStr): void;
  symlink(target: BStr, path: BStr): void;
  readlink(path: BStr): BStr;
  chmod(path: BStr, mode: number): void;
  utimes(path: BStr, atimeSec: number, mtimeSec: number): void;
  realpath(path: BStr): BStr;
  /** mode bits: 4 read, 2 write, 1 execute; 0 for existence. */
  access(path: BStr, mode: number): boolean;
  open(path: BStr, flags: OpenFlags, mode?: number): number;
  close(fd: number): void;
  /** Reads at `position`, or at the current offset when null. Returns the byte count, 0 at the end. */
  read(fd: number, buf: Uint8Array, offset: number, length: number, position: number | null): number;
  write(fd: number, buf: Uint8Array, offset?: number, length?: number, position?: number | null): number;
  ftruncate(fd: number, size: number): void;
  fstat(fd: number): Stat;
  fsync(fd: number): void;
  /** The path is on a network file system. */
  isRemote?(path: BStr): boolean;
  /** Bytes that are left on the file system of the path. */
  freeSpace?(path: BStr): number;
}

/** Reports what happens in directories, one watch per directory. */
export interface Watcher {
  /** `changed` gets the names it happens to; `moved` when they came or went. Returns a function that ends the watch. */
  add(dir: BStr, changed: (name: BStr, moved: boolean) => void): () => void;
  /** Resolves when everything that happened before the call was reported. */
  settled(): Promise<void>;
}

export interface InflateResult {
  data: Uint8Array;
  /** Compressed bytes consumed, which locates the next object in a pack. */
  consumed: number;
}

export interface Zlib {
  /** zlib stream (RFC 1950). `size` is the expected output size when known. */
  inflate(input: Uint8Array, size?: number): InflateResult;
  /** At least the first `count` bytes (fewer only when the stream is shorter), from a possibly cut-off input. */
  inflatePrefix(input: Uint8Array, count: number): Uint8Array;
  deflate(data: Uint8Array, level?: number): Uint8Array;
  gzip(data: Uint8Array, level?: number): Uint8Array;
  gunzip(data: Uint8Array): Uint8Array;
  /** `seed` is the checksum of what came before. */
  crc32(data: Uint8Array, seed?: number): number;
}

export interface Hasher {
  update(data: Uint8Array): this;
  /** Lower-case hex digest. */
  digest(): string;
}

export type HashName = "sha1" | "sha256";

export type StdioSpec = "inherit" | "pipe" | "ignore" | Uint8Array | { fd: number };

export interface SpawnOptions {
  cwd?: BStr;
  /** Complete environment for the child. */
  env?: Record<string, BStr>;
  /** Run through `/bin/sh -c` when the command holds shell syntax. */
  shell?: boolean;
  stdin?: StdioSpec;
  stdout?: StdioSpec;
  stderr?: StdioSpec;
  /** Extra descriptors, handed over as 3, 4, ... */
  extra?: StdioSpec[];
  argv0?: BStr;
  /** `spawn` only: in a session of its own, and it may outlive us. */
  detached?: boolean;
  /** Pass on the descriptors above 2 that were open when we started. */
  passOn?: boolean;
}

export interface SpawnResult {
  /** Exit status; 128 + n when killed by signal n; -1 when it could not start. */
  status: number;
  signal: string | null;
  /** Number of the process that ran. */
  pid?: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
  /** errno name when the program could not be started. */
  error?: string;
}

export interface ChildProcess {
  readonly pid: number;
  readonly stdin: ByteSink | null;
  readonly stdout: ByteSource | null;
  readonly stderr: ByteSource | null;
  wait(): Promise<{ status: number; signal: string | null }>;
  kill(signal?: string): void;
}

/** Pull-based async byte stream. */
export interface ByteSource {
  /** Next chunk, or null at the end. */
  read(): Promise<Uint8Array | null>;
  close(): void;
}

export interface ByteSink {
  write(data: Uint8Array): Promise<void>;
  /** No more data; the reader sees the end. */
  end(): Promise<void>;
}

export interface Duplex {
  source: ByteSource;
  sink: ByteSink;
  close(): void;
}

/** A child we talk to back and forth without leaving synchronous code. */
export interface SyncPipe {
  readonly pid: number;
  /** Descriptor of the child's input, to hand to other children. */
  readonly fd: number;
  write(data: Uint8Array): void;
  /** Exactly `n` bytes; fewer only when the child closed its output. */
  read(n: number): Uint8Array;
  /** Close the child's input. */
  end(): void;
  kill(signal?: string): void;
  /** Exit status, once the child is gone. */
  wait(): Promise<number>;
}

export interface Processes {
  openPipe(argv: readonly BStr[], opts: SpawnOptions): SyncPipe;
  runSync(argv: readonly BStr[], opts: SpawnOptions): SpawnResult;
  spawn(argv: readonly BStr[], opts: SpawnOptions): ChildProcess;
}

export interface HttpRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body?: Uint8Array | ByteSource;
  signal?: AbortSignal;
  /** Options that only a socket-level client can honour. */
  tls?: { verify?: boolean; ca?: BStr; cert?: BStr; key?: BStr };
  proxy?: string;
  followRedirects?: boolean;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  url: string;
  headers: Headers;
  body: ByteSource;
}

export interface Peer {
  address: string;
  port: number;
}

export interface Connection extends Duplex {
  /** null for connections on this machine without an address. */
  peer: Peer | null;
}

export interface Listener {
  /** Where it listens, with the port the system picked. */
  readonly at: Peer | null;
  close(): void;
}

/** A connection used without leaving synchronous code. */
export interface SyncSocket {
  write(data: Uint8Array): void;
  /** What arrives next, null at the end. */
  read(): Uint8Array | null;
  close(): void;
}

export interface Network {
  http(req: HttpRequest): Promise<HttpResponse>;
  /** Raw TCP for git:// ; absent in browsers. */
  tcp?(host: string, port: number, opts?: { family?: 4 | 6 }): Promise<Connection>;
  /** A socket in the file system. */
  unix?(path: BStr): Promise<Duplex>;
  /** The same for synchronous code; null when nobody listens. */
  unixSync?(path: BStr): SyncSocket | null;
  /** Accept connections on an address or on a socket in the file system. */
  listen?(where: { host?: string; port: number; reuse?: boolean } | { path: BStr }, onConnection: (c: Connection) => void): Promise<Listener>;
}

/** What this runs on, for bug reports. */
export interface SystemFacts {
  /** Name, release, version and machine type of the system. */
  readonly system: string;
  readonly release: string;
  readonly version: string;
  readonly machine: string;
  /** Names and versions of the JavaScript engine and the libraries that come with it. */
  readonly runtime: readonly (readonly [name: string, version: string])[];
}

export interface Platform {
  readonly name: "node" | "browser";
  readonly fs: FileSystem;
  readonly zlib: Zlib;
  /** Digest of the parts, in order, as lower-case hex. */
  hash(algo: HashName, ...parts: Uint8Array[]): string;
  createHash(algo: HashName): Hasher;
  hmac(algo: HashName | "sha1", key: Uint8Array, data: Uint8Array): string;
  randomBytes(n: number): Uint8Array;
  /** Milliseconds since the epoch. */
  now(): number;
  /** Minutes east of UTC in the zone named by TZ (or the system's) at that moment. */
  tzOffset(epochSec: number, tz?: string): number;
  pid(): number;
  /** Whether a process with this number exists; absent when we cannot know. */
  isRunning?(pid: number): boolean;
  /** Names of the programs that started this one, the nearest first. */
  ancestry?(): BStr[];
  uid(): number;
  umask(): number;
  hostname(): string;
  facts(): SystemFacts;
  /** Login name and full name of the current user, when the system knows them. */
  user(): { name: BStr; gecos: BStr; home: BStr } | null;
  homeOf(user: BStr): BStr | null;
  cpus(): number;
  sleep(ms: number): void;
  readonly processes?: Processes;
  readonly network?: Network;
  /**
   * Call `f` instead of dying from a signal that asks us to end, and leave the
   * keys that stop a program to the one we wait for. Returns how to undo it.
   * Only works while nothing synchronous runs.
   */
  onDeath?(f: () => void): () => void;
  /** End as a signal ends a program. */
  dieOf?(signal: string): void;
  /** `lost` is called when events may have been missed. */
  watcher?(lost: () => void): Watcher;
  isatty(fd: number): boolean;
  /** Put a question to the person at the terminal and return the line typed. Throws a system error without one. */
  askTerminal?(prompt: BStr, echo: boolean): BStr;
  /** Wait for a key at the terminal on standard input; null at its end. Special keys give several characters. */
  readKey?(): BStr | null;
  columns(): number | null;
}
