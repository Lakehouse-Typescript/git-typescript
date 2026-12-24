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
  /** A piece of a deflate stream (RFC 1951) that begins and ends at a byte, for joining. */
  deflatePart(data: Uint8Array, level: number, last: boolean): Uint8Array;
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
  /** What it writes to the pipes among `extra`. */
  readonly extra: readonly (ByteSource | null)[];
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
  /** Talk over a descriptor that whoever started us left open. */
  attach(fd: number, how: "r" | "w" | "rw"): Duplex;
}

export interface HttpRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body?: Uint8Array | ByteSource;
  signal?: AbortSignal;
  /** Where false, a redirection is an answer like others. */
  followRedirects?: boolean;
  /** The rest is only for those who work with sockets. */
  tls?: TlsOptions;
  ftp?: FtpOptions;
  proxy?: HttpProxy | null;
  /** Addresses of the host, when they are not to be looked up. */
  addresses?: readonly string[];
  /** Give up when less than `limit` bytes a second arrive for `time` seconds. */
  lowSpeed?: { limit: number; time: number };
  /** Seconds until a quiet connection is probed. */
  keepAliveIdle?: number;
  family?: 4 | 6;
  /** Do without newer versions of HTTP. */
  oldVersion?: boolean;
  /** Told right before the request goes out, as the version of HTTP is not known before there is a connection. */
  onSend?: (version: string) => void;
  /** Hears what happens to the connection. */
  onInfo?: (text: string) => void;
}

/** What only FTP servers get to know. */
export interface FtpOptions {
  username?: string;
  password?: string;
  /** Ask for the port of a file with EPSV first. */
  epsv?: boolean;
  /** Protect connections that begin without, if the server can do that. */
  secureIfOffered?: boolean;
}

/** Files are named by their paths. */
export interface TlsOptions {
  verify?: boolean;
  caFile?: BStr;
  caDir?: BStr;
  cert?: BStr;
  certType?: "PEM" | "DER" | "P12";
  key?: BStr;
  passphrase?: BStr;
  minVersion?: "TLSv1" | "TLSv1.1" | "TLSv1.2" | "TLSv1.3";
  ciphers?: string;
  /** A file with the public key, or "sha256//..." with one or more hashes. */
  pinnedKey?: BStr;
}

export interface HttpProxy {
  kind: "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h";
  host: string;
  port: number;
  /** A socket on this machine instead of a host. */
  path?: BStr;
  /** Value of the Proxy-Authorization header. */
  authorization?: string;
  /** Login for SOCKS. */
  user?: string;
  password?: string;
  tls?: TlsOptions;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  /** Version of the protocol, such as "1.1", where known. */
  version?: string;
  /** Where the answer came from after redirections. */
  url: string;
  headers: Headers;
  /** Headers as they came, in order, where known. */
  rawHeaders?: [string, string][];
  body: ByteSource;
}

/** An exchange that came to nothing. */
export class HttpError extends Error {
  override readonly name = "HttpError";
  constructor(
    /** For the user, such as "Could not resolve host: example.com". */
    message: string,
    /** The number that curl has for this kind of failure. */
    readonly code: number,
    /** The refusal of a proxy to build a tunnel. */
    readonly answer: { status: number; rawHeaders: [string, string][] } | null = null,
  ) {
    super(message);
  }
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
  /** The addresses of a host and its canonical name; null when there is no such host. */
  resolve?(host: BStr): Promise<{ addresses: string[]; canonical: string } | null>;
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
  /** Fires when nobody wants the work any more. */
  readonly stop?: AbortSignal;
  /**
   * Call `f` instead of dying from a signal that asks us to end, and leave the
   * keys that stop a program to the one we wait for. Returns how to undo it.
   * Only works while nothing synchronous runs.
   */
  onDeath?(f: () => void): () => Promise<void>;
  /** Go on when no signal can get past us any more. For starting a program that may send one at once. */
  openEars?(): Promise<void>;
  /** Look up a user and a group, whose rights the program can take on. Without a group it is the user's own. */
  account?(user: BStr, group: BStr | null): { become(): void } | "no user" | "no group";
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
