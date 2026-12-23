import * as fs from "node:fs";
import type { ChildProcess as NodeChild } from "node:child_process";
import type { Hash } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { ZlibOptions } from "node:zlib";
import { bin, fromText, isAscii, toText, unbin, type BStr } from "../util/bytes.js";
import { shellArgv } from "../util/quote.js";
import { dirname, resolve } from "../util/paths.js";
import { offsetFor } from "./timezone.js";
import { inflateRaw, InflateSize } from "./zlib/inflate.js";
import { childProcess, crypto, isatty, net, os, tty, zlib } from "./builtins.js";
import { nodeNetwork } from "./node-net.js";
import { nodeWatcher } from "./node-watch.js";
import type {
  ByteSink,
  ByteSource,
  ChildProcess,
  DirEntry,
  Duplex,
  FileSystem,
  HashName,
  OpenFlags,
  Platform,
  Processes,
  SpawnResult,
  Stat,
  StdioSpec,
  SyncPipe,
  Zlib,
} from "./types.js";

const native = (p: BStr): string | Buffer => (isAscii(p) ? p : Buffer.from(p, "latin1"));

const E9 = 1_000_000_000n;
function convert(s: fs.BigIntStats): Stat {
  return {
    mode: Number(s.mode),
    size: Number(s.size),
    mtimeSec: Number(s.mtimeNs / E9),
    mtimeNsec: Number(s.mtimeNs % E9),
    ctimeSec: Number(s.ctimeNs / E9),
    ctimeNsec: Number(s.ctimeNs % E9),
    dev: Number(s.dev),
    ino: Number(s.ino),
    uid: Number(s.uid),
    gid: Number(s.gid),
    nlink: Number(s.nlink),
    blocks: Number(s.blocks),
  };
}

const BIG = { bigint: true, throwIfNoEntry: false } as const;

function statOrNull(call: () => fs.BigIntStats | undefined): Stat | null {
  try {
    const s = call();
    return s ? convert(s) : null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
}

const retryWait = new Int32Array(new SharedArrayBuffer(4));
/** A non-blocking pipe or terminal may ask to be tried again. */
export function retry<T>(call: () => T): T {
  for (;;) {
    try {
      return call();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EAGAIN" && code !== "EINTR") throw e;
      Atomics.wait(retryWait, 0, 0, 2);
    }
  }
}

/** Node takes no more than 2 GiB in one call. */
const MOST = 1 << 30;

function readHuge(path: string | Buffer): Uint8Array {
  const fd = fs.openSync(path, "r");
  try {
    const out = new Uint8Array(fs.fstatSync(fd).size);
    let at = 0;
    while (at < out.length) {
      const n = fs.readSync(fd, out, at, Math.min(MOST, out.length - at), at);
      if (n === 0) break;
      at += n;
    }
    return out.subarray(0, at);
  } finally {
    fs.closeSync(fd);
  }
}

export const nodeFs: FileSystem = {
  stat: (p) => statOrNull(() => fs.statSync(native(p), BIG)),
  lstat: (p) => statOrNull(() => fs.lstatSync(native(p), BIG)),
  readFile(p) {
    try {
      return fs.readFileSync(native(p));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ERR_FS_FILE_TOO_LARGE") throw e;
      return readHuge(native(p));
    }
  },
  writeFile(p, data, opts) {
    const flag = opts?.flag ?? "w";
    const mode = opts?.mode ?? 0o666;
    if (data.length <= MOST) return fs.writeFileSync(native(p), data, { flag, mode });
    const fd = fs.openSync(native(p), flag, mode);
    try {
      nodeFs.write(fd, data);
    } finally {
      fs.closeSync(fd);
    }
  },
  readdir(p): DirEntry[] {
    const list = fs.readdirSync(native(p) as string, { withFileTypes: true, encoding: "latin1" as BufferEncoding });
    const out: DirEntry[] = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const d = list[i]!;
      out[i] = {
        name: d.name,
        kind: d.isFile() ? "file" : d.isDirectory() ? "dir" : d.isSymbolicLink() ? "symlink" : "other",
      };
    }
    return out;
  },
  mkdir: (p, mode) => void fs.mkdirSync(native(p), { mode: mode ?? 0o777 }),
  rmdir: (p) => fs.rmdirSync(native(p)),
  unlink: (p) => fs.unlinkSync(native(p)),
  rename: (a, b) => fs.renameSync(native(a), native(b)),
  link: (a, b) => fs.linkSync(native(a), native(b)),
  symlink: (t, p) => fs.symlinkSync(native(t), native(p)),
  readlink: (p) => fs.readlinkSync(native(p), "latin1" as BufferEncoding),
  chmod: (p, m) => fs.chmodSync(native(p), m),
  utimes: (p, a, m) => fs.utimesSync(native(p), a, m),
  realpath: (p) => fs.realpathSync.native(native(p), "latin1" as BufferEncoding),
  access(p, mode) {
    try {
      fs.accessSync(native(p), mode);
      return true;
    } catch {
      return false;
    }
  },
  open: (p, flags: OpenFlags, mode) => fs.openSync(native(p), flags, mode ?? 0o666),
  close: (fd) => fs.closeSync(fd),
  read: (fd, buf, off, len, pos) => retry(() => fs.readSync(fd, buf, off, len, pos)),
  write(fd, buf, offset = 0, length = buf.length - offset, position = null) {
    let done = 0;
    while (done < length) {
      done += retry(() => fs.writeSync(fd, buf, offset + done, Math.min(MOST, length - done), position === null ? null : position + done));
    }
    return done;
  },
  ftruncate: (fd, size) => fs.ftruncateSync(fd, size),
  fstat: (fd) => convert(fs.fstatSync(fd, { bigint: true })),
  fsync: (fd) => fs.fsyncSync(fd),
  freeSpace(p) {
    const s = fs.statfsSync(native(p));
    return s.bavail * s.bsize;
  },
  isRemote: (p) => process.platform === "linux" && REMOTE.has(fs.statfsSync(native(p)).type),
};

/** NFS, SMB, CIFS, SMB2, AFS, Coda and FUSE, as statfs() numbers them on Linux. */
const REMOTE = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x5346414f, 0x73757245, 0x65735546]);

/** Below this the pure TypeScript inflater beats crossing into zlib. */
const SMALL = 512;

const nodeZlib: Zlib = {
  inflate(input, size) {
    if (size !== undefined && size <= SMALL) return inflateRaw(input, size);
    // zlib would copy a huge tail around for nothing, so hand it a window first.
    const cap = size === undefined ? input.length : Math.min(input.length, size + (size >>> 6) + 1024);
    const attempt = (view: Uint8Array): { data: Uint8Array; consumed: number } => {
      const r = zlib().inflateSync(view, {
        info: true,
        chunkSize: size === undefined ? 65536 : Math.max(64, size + 1),
        maxOutputLength: size === undefined ? undefined : size + 1,
      } as ZlibOptions) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
      return { data: r.buffer, consumed: r.engine.bytesWritten };
    };
    try {
      if (cap === input.length) return attempt(input);
      try {
        return attempt(input.subarray(0, cap));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "Z_BUF_ERROR") throw e;
      }
      return attempt(input);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new InflateSize("output larger than expected");
      throw e;
    }
  },
  inflatePrefix: (input, count) => inflateRaw(input, undefined, count).data,
  deflate: (data, level) => zlib().deflateSync(data, { level: level ?? -1 }),
  deflatePart: (data, level, last) => zlib().deflateRawSync(data, { level, finishFlush: last ? zlib().constants.Z_FINISH : zlib().constants.Z_SYNC_FLUSH }),
  gzip: (data, level) => zlib().gzipSync(data, { level: level ?? 6 }),
  gunzip: (data) => zlib().gunzipSync(data),
  crc32: (data, seed) => zlib().crc32(data, seed),
};

function envFor(env: Record<string, BStr> | undefined): NodeJS.ProcessEnv {
  if (!env) return process.env;
  const out: NodeJS.ProcessEnv = {};
  for (const k in env) out[toText(k)] = toText(env[k]!);
  return out;
}

const signalNumber = (name: string): number => (os().constants.signals as Record<string, number>)[name] ?? 0;

function stdioFor(spec: StdioSpec | undefined, dflt: "inherit" | "pipe" | "ignore"): "inherit" | "pipe" | "ignore" | number {
  if (spec === undefined) return dflt;
  if (typeof spec === "string") return spec;
  if (spec instanceof Uint8Array) return "pipe";
  return spec.fd;
}

/** Descriptors that our parent gave us beyond the usual three, as places 3, 4, ... of a child. */
function given(): (number | "ignore")[] {
  const link = (fd: number): string | null => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      return null;
    }
  };
  const writable = (fd: number): number => {
    const flags = parseInt(/^flags:\s*([0-7]+)/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "latin1"))?.[1] ?? "0", 8);
    return flags & 3;
  };
  const all = readNumbers("/proc/self/fd").map((fd) => ({ fd, target: link(fd) }));
  const out: (number | "ignore")[] = [];
  for (let fd = 3; fd < 10; fd++) {
    const target = all.find((x) => x.fd === fd)?.target ?? null;
    if (target === null || target.startsWith("anon_inode:")) continue;
    // The runtime talks to itself through pipes of which it holds both ends.
    if (target.startsWith("pipe:") && all.some((x) => x.target === target && writable(x.fd) + writable(fd) === 1)) continue;
    while (out.length < fd - 3) out.push("ignore");
    out.push(fd);
  }
  return out;
}

function readNumbers(dir: string): number[] {
  try {
    return fs.readdirSync(dir).map(Number);
  } catch {
    return [];
  }
}

export function sourceOf(stream: Readable): ByteSource {
  let ended = false;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  const stir = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  stream.on("readable", stir);
  stream.on("end", () => {
    ended = true;
    stir();
  });
  stream.on("error", (e) => {
    failure = e;
    stir();
  });
  stream.on("close", () => {
    ended = true;
    stir();
  });
  return {
    async read() {
      for (;;) {
        const c = stream.read() as Uint8Array | null;
        if (c !== null) return c;
        if (failure) throw failure;
        if (ended) return null;
        await new Promise<void>((r) => (wake = r));
      }
    },
    close: () => void stream.destroy(),
  };
}

export function sinkOf(stream: Writable): ByteSink {
  let failure: Error | null = null;
  stream.on("error", (e) => (failure = e));
  /** Node has its own word for writing to somebody who went away. */
  const plain = (e: NodeJS.ErrnoException): Error => (e.code === "ERR_STREAM_DESTROYED" ? Object.assign(new Error("broken pipe"), { code: "EPIPE" }) : e);
  return {
    write: (data) =>
      new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        stream.write(data, (e) => (e ? reject(plain(e)) : resolve()));
      }),
    end: () =>
      new Promise((resolve) => {
        if (failure || stream.destroyed) return resolve();
        stream.end(() => resolve());
        stream.once("error", () => resolve());
      }),
  };
}

function fileDuplex(fd: number): Duplex {
  const buffer = Buffer.allocUnsafe(65536);
  return {
    source: {
      read: () => {
        const n = fs.readSync(fd, buffer, 0, buffer.length, null);
        return Promise.resolve(n > 0 ? new Uint8Array(buffer.subarray(0, n)) : null);
      },
      close() {},
    },
    sink: {
      write: (data) => {
        for (let at = 0; at < data.length; ) at += fs.writeSync(fd, data, at, data.length - at);
        return Promise.resolve();
      },
      end: () => Promise.resolve(),
    },
    close() {},
  };
}

/** Node takes no empty name, but nothing has the name " " either. */
const programName = (name: BStr): string => toText(name) || " ";

export const nodeProcesses: Processes = {
  openPipe(argv0, opts): SyncPipe {
    const argv = opts.shell ? shellArgv(argv0) : [...argv0];
    const child = childProcess().spawn(programName(argv[0]!), argv.slice(1).map(toText), {
      cwd: opts.cwd === undefined ? undefined : toText(opts.cwd),
      env: envFor(opts.env),
      stdio: ["pipe", opts.stdout === undefined ? "pipe" : stdioFor(opts.stdout, "pipe"), stdioFor(opts.stderr, "inherit"), ...(opts.extra ?? []).map((e) => stdioFor(e, "ignore"))],
    });
    const gone = new Promise<number>((resolve) => {
      child.once("exit", (code, sig) => resolve(sig ? 128 + signalNumber(sig) : (code ?? -1)));
      child.once("error", () => resolve(-1));
    });
    child.on("error", () => {});
    child.stdin!.on("error", () => {});
    if (child.pid === undefined) throw Object.assign(new Error(`cannot run ${argv[0]}`), { code: argv[0]!.includes("/") && fs.existsSync(toText(resolve(opts.cwd ?? "", argv[0]!))) ? "EACCES" : "ENOENT" });
    child.unref();
    type Handle = { fd: number; setBlocking(on: boolean): number; unref(): void };
    const input = (child.stdin as unknown as { _handle: Handle })._handle;
    const output = child.stdout ? (child.stdout as unknown as { _handle: Handle })._handle : null;
    for (const h of output ? [input, output] : [input]) {
      h.setBlocking(true);
      h.unref();
    }
    return {
      pid: child.pid,
      fd: input.fd,
      write(data) {
        for (let at = 0; at < data.length; ) at += retry(() => fs.writeSync(input.fd, data, at, data.length - at));
      },
      read(n) {
        const out = Buffer.allocUnsafe(n);
        let got = 0;
        while (output && got < n) {
          const r = retry(() => fs.readSync(output.fd, out, got, n - got, null));
          if (r === 0) break;
          got += r;
        }
        return out.subarray(0, got);
      },
      end: () => closeNow(child.stdin!),
      kill: (signal) => void child.kill((signal ?? "SIGTERM") as NodeJS.Signals),
      wait() {
        child.ref();
        return gone;
      },
    };
  },
  runSync(argv0, opts): SpawnResult {
    const argv = opts.shell ? shellArgv(argv0) : [...argv0];
    const input = opts.stdin instanceof Uint8Array ? opts.stdin : undefined;
    const r = childProcess().spawnSync(programName(argv[0]!), argv.slice(1).map(toText), {
      cwd: opts.cwd === undefined ? undefined : toText(opts.cwd),
      env: envFor(opts.env),
      input,
      argv0: opts.argv0 === undefined ? undefined : toText(opts.argv0),
      maxBuffer: Infinity,
      stdio: [
        stdioFor(opts.stdin, "ignore"),
        stdioFor(opts.stdout, "pipe"),
        stdioFor(opts.stderr, "inherit"),
        ...(opts.extra ?? []).map((e) => stdioFor(e, "ignore")),
      ],
    });
    // An early exit of the child while we still feed it is its business, not an error.
    const err = r.error && (r.error as NodeJS.ErrnoException).code !== "EPIPE" ? (r.error as NodeJS.ErrnoException).code : undefined;
    return {
      pid: r.pid,
      status: r.signal ? 128 + signalNumber(r.signal) : (r.status ?? -1),
      signal: r.signal,
      stdout: r.stdout ?? new Uint8Array(0),
      stderr: r.stderr ?? new Uint8Array(0),
      ...(err ? { error: err } : {}),
    };
  },
  attach(fd, how) {
    if (fd < 0) throw Object.assign(new Error("bad file descriptor"), { code: "EBADF" });
    if (fs.fstatSync(fd).isFile()) return fileDuplex(fd);
    const s = new (net().Socket)({ fd, readable: how !== "w", writable: how !== "r", allowHalfOpen: true });
    return { source: sourceOf(s), sink: sinkOf(s), close: () => void s.destroy() };
  },
  spawn(argv0, opts): ChildProcess {
    const argv = opts.shell ? shellArgv(argv0) : [...argv0];
    const start = (): NodeChild => childProcess().spawn(programName(argv[0]!), argv.slice(1).map(toText), {
      cwd: opts.cwd === undefined ? undefined : toText(opts.cwd),
      env: envFor(opts.env),
      argv0: opts.argv0 === undefined ? undefined : toText(opts.argv0),
      stdio: [
        stdioFor(opts.stdin, "pipe"),
        stdioFor(opts.stdout, "pipe"),
        stdioFor(opts.stderr, "inherit"),
        ...(opts.extra ?? []).map((e) => stdioFor(e, "ignore")),
        ...(opts.passOn ? given() : []),
      ],
      detached: opts.detached ?? false,
    });
    let child: NodeChild;
    try {
      child = start();
    } catch (e) {
      // Some reasons for not starting come as exceptions, others as events.
      return { pid: -1, stdin: null, stdout: null, stderr: null, extra: [], wait: () => Promise.reject(e as Error), kill() {} };
    }
    if (opts.detached) child.unref();
    const done = new Promise<{ status: number; signal: string | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve({ status: signal ? 128 + signalNumber(signal) : (status ?? -1), signal }));
    });
    done.catch(() => {});
    if (opts.stdin instanceof Uint8Array) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.stdin);
    }
    return {
      pid: child.pid ?? -1,
      stdin: child.stdin && !(opts.stdin instanceof Uint8Array) ? sinkOf(child.stdin) : null,
      stdout: child.stdout ? sourceOf(child.stdout) : null,
      stderr: child.stderr ? sourceOf(child.stderr) : null,
      extra: (opts.extra ?? []).map((_, i) => (child.stdio[i + 3] ? sourceOf(child.stdio[i + 3] as Readable) : null)),
      wait: () => done,
      kill: (signal) => void child.kill((signal ?? "SIGTERM") as NodeJS.Signals),
    };
  },
};

function passwd(match: (f: string[]) => boolean): { name: BStr; gecos: BStr; home: BStr } | null {
  let text: string;
  try {
    text = fs.readFileSync("/etc/passwd", "latin1");
  } catch {
    return null;
  }
  for (const line of text.split("\n")) {
    const f = line.split(":");
    if (f.length >= 6 && match(f)) return { name: f[0]!, gecos: f[4]!.split(",")[0]!.replace(/&/g, f[0]!), home: f[5]! };
  }
  return null;
}

/** What destroy() does, except that it does not set up process.stderr on the way, which keeps a terminal open. */
function closeNow(stream: object): void {
  const s = stream as { _handle: { close(): void } | null };
  s._handle?.close();
  s._handle = null;
}

function feed(h: Hash, data: Uint8Array): void {
  if (data.length <= MOST) h.update(data);
  else for (let at = 0; at < data.length; at += MOST) h.update(data.subarray(at, at + MOST));
}

export const nodePlatform: Platform = {
  name: "node",
  fs: nodeFs,
  zlib: nodeZlib,
  hash(algo: HashName, ...parts) {
    if (parts.length === 1 && parts[0]!.length <= MOST) return crypto().hash(algo, parts[0]!, "hex");
    const h = crypto().createHash(algo);
    for (const p of parts) feed(h, p);
    return h.digest("hex");
  },
  createHash(algo) {
    const h = crypto().createHash(algo);
    return {
      update(d) {
        feed(h, d);
        return this;
      },
      digest: () => h.digest("hex"),
    };
  },
  hmac: (algo, key, data) => crypto().createHmac(algo, key).update(data).digest("hex"),
  randomBytes: (n) => crypto().randomBytes(n),
  now: () => Date.now(),
  tzOffset(epochSec, tz) {
    const system = (s: number): number => -new Date(s * 1000).getTimezoneOffset();
    return offsetFor(epochSec, tz, system);
  },
  pid: () => process.pid,
  isRunning(pid) {
    try {
      return process.kill(pid, 0);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  ancestry() {
    const names: BStr[] = [];
    const read = (pid: number, what: string): BStr => bin(fs.readFileSync(`/proc/${pid}/${what}`));
    // Our own programs run under another name.
    const home = (script: BStr): BStr => dirname(dirname(resolve("/", script)));
    const ours = home(fromText(process.argv[1] ?? ""));
    try {
      for (let pid = process.ppid; pid > 0; ) {
        const m = /^\d+ \(([^]*)\) \S+ (\d+)/.exec(read(pid, "stat"))!;
        const [, file = ""] = read(pid, "cmdline").split("\0");
        names.push(file.includes("/") && home(file) === ours ? "git" : m[1]!);
        pid = Number(m[2]);
      }
    } catch {
      // only some systems tell
    }
    return names;
  },
  uid: () => process.geteuid?.() ?? 0,
  umask: () => process.umask(),
  hostname: () => os().hostname(),
  facts: () => ({
    system: os().type(),
    release: os().release(),
    version: os().version(),
    machine: os().machine(),
    runtime: [["node", process.versions.node], ["OpenSSL", process.versions.openssl ?? "none"], ["zlib", process.versions.zlib ?? "none"]],
  }),
  user() {
    const uid = String(process.getuid?.() ?? -1);
    const found = passwd((f) => f[2] === uid);
    if (found) return found;
    try {
      const u = os().userInfo();
      return { name: fromText(u.username), gecos: "", home: fromText(u.homedir) };
    } catch {
      return null;
    }
  },
  homeOf: (user) => passwd((f) => f[0] === user)?.home ?? null,
  cpus: () => os().availableParallelism(),
  sleep(ms) {
    if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
  processes: nodeProcesses,
  network: nodeNetwork,
  watcher: nodeWatcher,
  onDeath(f) {
    const ending = ["SIGTERM", "SIGHUP"].map((s) => {
      const die = (): void => {
        f();
        process.removeAllListeners(s);
        process.kill(process.pid, s);
      };
      return [s, die] as const;
    });
    const all = [...ending, ...["SIGINT", "SIGQUIT"].map((s) => [s, () => {}] as const)];
    for (const [s, h] of all) process.on(s, h);
    return async () => {
      // The end of a child can be heard before a signal that came first.
      await new Promise((resolve) => setImmediate(resolve));
      for (const [s, h] of all) process.off(s, h);
    };
  },
  account(user, group) {
    const lines = (file: string): string[][] => fs.readFileSync(file, "latin1").split("\n").map((l) => l.split(":"));
    const u = lines("/etc/passwd").find((f) => f[0] === user);
    if (!u) return "no user";
    const gid = group === null ? u[3] : lines("/etc/group").find((f) => f[0] === group)?.[2];
    if (gid === undefined) return "no group";
    return {
      become() {
        (process as unknown as { initgroups(user: string, group: number): void }).initgroups(user, Number(gid));
        process.setgid!(Number(gid));
        process.setuid!(Number(u[2]));
      },
    };
  },
  dieOf: (signal) => void process.kill(process.pid, signal),
  isatty,
  askTerminal(prompt, echo) {
    const fd = fs.openSync("/dev/tty", "r+");
    const stty = (how: string): void => void childProcess().spawnSync("stty", [how], { stdio: [fd, "ignore", "ignore"] });
    try {
      if (!echo) stty("-echo");
      fs.writeSync(fd, Buffer.from(prompt, "latin1"));
      let line = "";
      const one = Buffer.alloc(1);
      while (fs.readSync(fd, one, 0, 1, null) === 1 && one[0] !== 10) line += String.fromCharCode(one[0]!);
      return line;
    } finally {
      if (!echo) {
        stty("echo");
        fs.writeSync(fd, "\n");
      }
      fs.closeSync(fd);
    }
  },
  readKey() {
    const stty = (...how: string[]): string => childProcess().spawnSync("stty", how, { stdio: [0, "pipe", "ignore"], encoding: "latin1" }).stdout.trim();
    const before = stty("-g");
    const one = Buffer.alloc(1);
    const read = (): string => (fs.readSync(0, one, 0, 1, null) === 1 ? String.fromCharCode(one[0]!) : "");
    try {
      stty("-icanon", "-echo", "min", "1", "time", "0");
      let key = read();
      if (key === "\x1b") {
        key = "^[";
        stty("min", "0", "time", "1");
        for (let more = read(); more !== ""; more = read()) key += more;
      }
      // What was typed ahead was not meant for the next question.
      stty("min", "0", "time", "0");
      while (read() !== "");
      return key === "" ? null : key;
    } finally {
      stty(before);
    }
  },
  columns() {
    if (isatty(1)) {
      const out = new (tty().WriteStream)(1);
      const n = out.columns;
      closeNow(out);
      return n || null;
    }
    return null;
  },
};

export { bin, unbin };
