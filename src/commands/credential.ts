import type { Invocation } from "../cli/command.js";
import { Options, USAGE } from "../cli/options.js";
import { childEnv } from "../cli/main.js";
import type { Context } from "../context.js";
import { protectedConfig } from "../setup.js";
import { serveCredentials } from "../server/credential-cache.js";
import { CredentialFile } from "../transport/credential-store.js";
import { Credential, Credentials } from "../transport/credential.js";
import { drain } from "../transport/pktline.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal, isErrno, strerror } from "../util/errors.js";
import { exists, isDirectory, mkdirs, removeFile } from "../util/fsutil.js";
import { dirname, isAbs } from "../util/paths.js";

export function credential(c: Invocation): number {
  const { ctx, args } = c;
  const usage = "usage: git credential (fill|approve|reject)\n";
  if (args.length === 1 && args[0] === "-h") {
    ctx.out(usage);
    return USAGE;
  }
  if (args.length !== 1) {
    ctx.err(usage);
    return USAGE;
  }
  if (args[0] === "capability") {
    ctx.out("version 0\ncapability authtype\ncapability state\n");
    return 0;
  }
  const cred = new Credential();
  if (!cred.read(ctx, bin(ctx.stdin.readAll()), "caller")) throw fatal("unable to read credential from stdin", "INVALID_ARGUMENT");
  const all = new Credentials(ctx, c.maybeRepo?.config ?? protectedConfig(ctx));
  if (args[0] === "fill") {
    all.fill(cred);
    ctx.out(cred.write("response"));
  } else if (args[0] === "approve") all.approve(cred);
  else if (args[0] === "reject") all.reject(cred);
  else {
    ctx.err(usage);
    return USAGE;
  }
  return 0;
}

export function credentialStore(c: Invocation): number {
  const { ctx } = c;
  let file: BStr | null = null;
  const o = new Options(ctx, ["git credential-store [<options>] <action>"]);
  o.str("file", "path", "fetch and store credentials in <path>", (v) => (file = v));
  const args = o.parse(c.args);
  if (args.length !== 1) throw o.usageError();
  const { env } = ctx;
  let paths: BStr[];
  if (file !== null) paths = [ctx.abs(file)];
  else {
    const xdg = env["XDG_CONFIG_HOME"] || (env["HOME"] !== undefined ? `${env["HOME"]}/.config` : null);
    paths = env["HOME"] !== undefined ? [`${env["HOME"]}/.git-credentials`] : [];
    if (xdg !== null) paths.push(`${xdg}/git/credentials`);
  }
  if (!paths.length) throw fatal("unable to set up default path; use --file", "INVALID_ARGUMENT");
  const cred = new Credential();
  if (!cred.read(ctx, bin(ctx.stdin.readAll()), "caller")) throw fatal("unable to read credential", "INVALID_ARGUMENT");
  const config = c.maybeRepo?.config ?? protectedConfig(ctx);
  const timeout = (): number => config.int("credentialstore.locktimeout") ?? config.int("credentialstore.locktimeoutms") ?? 1000;
  const files = paths.map((p) => new CredentialFile(ctx, p));
  switch (args[0]) {
    case "get":
      for (const f of files) {
        const hit = f.find(cred);
        if (!hit) continue;
        ctx.out(`username=${hit.username}\npassword=${hit.password}\n`);
        break;
      }
      break;
    case "erase":
      if (cred.protocol === null && cred.host === null && cred.path === null && cred.username === null) break;
      for (const f of files) if (exists(ctx.fs, f.path)) f.rewrite(cred, null, timeout());
      break;
    case "store":
      if (cred.protocol === null || (cred.host === null && cred.path === null) || cred.username === null || cred.password === null) break;
      (files.find((f) => exists(ctx.fs, f.path)) ?? files[0]!).rewrite(cred, cred, timeout());
      break;
  }
  return 0;
}

function defaultSocket(ctx: Context): BStr | null {
  const { env, fs } = ctx;
  if (env["HOME"] !== undefined) {
    const old = `${env["HOME"]}/.git-credential-cache`;
    if (isDirectory(fs, old)) return `${old}/socket`;
  }
  const cache = env["XDG_CACHE_HOME"] || (env["HOME"] !== undefined ? `${env["HOME"]}/.cache` : null);
  return cache === null ? null : `${cache}/git/credential/socket`;
}

export async function credentialCache(c: Invocation): Promise<number> {
  const { ctx } = c;
  let socket: BStr | null = null;
  let timeout = 900;
  const o = new Options(ctx, ["git credential-cache [<options>] <action>"]);
  o.int("timeout", "n", "number of seconds to cache credentials", (n) => (timeout = n));
  o.str("socket", "path", "path of cache-daemon socket", (v) => (socket = v));
  const [action, ...more] = o.parse(c.args);
  if (action === undefined || more.length) throw o.usageError();
  if (action === "capability") {
    ctx.out("version 0\ncapability authtype\n");
    return 0;
  }
  if (!["get", "store", "erase", "exit"].includes(action!)) return 0;
  const path = socket ?? defaultSocket(ctx);
  if (path === null) throw fatal("unable to find a suitable socket path; use --socket", "INVALID_ARGUMENT");
  const input = action === "get" || action === "store" || action === "erase" ? ctx.stdin.readAll() : new Uint8Array(0);
  const { network } = ctx.platform;
  if (!network?.unix) throw fatal("credential-cache unavailable; no unix socket support", "UNSUPPORTED");
  const talk = async (): Promise<void> => {
    const s = await network.unix!(path);
    try {
      await s.sink.write(unbin(`action=${action}\ntimeout=${timeout}\n`));
      if (input.length) await s.sink.write(input);
      await s.sink.end();
      ctx.stdout.write(await drain(s.source));
    } finally {
      s.close();
    }
  };
  try {
    await talk();
  } catch (e) {
    if (!isErrno(e, "ENOENT", "ECONNREFUSED", "ENOTDIR", "ENXIO")) throw fatal(`unable to connect to cache daemon: ${strerror(e)}`, "FATAL");
    if (action !== "store") return 0;
    startDaemon(ctx, path);
    try {
      await talk();
    } catch (again) {
      throw fatal(`unable to connect to cache daemon: ${strerror(again)}`, "FATAL");
    }
  }
  return 0;
}

function startDaemon(ctx: Context, socket: BStr): void {
  const argv = ["git", "credential-cache--daemon", socket];
  ctx.traceChild(argv);
  const p = ctx.platform.processes!.openPipe(argv, { cwd: ctx.cwd, env: childEnv(ctx) });
  const word = bin(p.read(3));
  if (word !== "ok\n") throw fatal(`cache daemon did not start: ${word}`, "FATAL");
}

export async function credentialCacheDaemon(c: Invocation): Promise<number> {
  const { ctx } = c;
  const { fs } = ctx;
  let debug = false;
  const o = new Options(ctx, ["git credential-cache--daemon [--debug] <socket-path>"]);
  o.bool("debug", "print debugging messages to stderr", (v) => (debug = v));
  const [socket] = o.parse(c.args);
  if (socket === undefined) throw o.usageError();
  if (!isAbs(socket!)) throw fatal("socket directory must be an absolute path", "INVALID_ARGUMENT");
  const dir = dirname(socket!);
  const st = fs.stat(dir);
  if (st) {
    if (st.mode & 0o077) {
      throw fatal(`The permissions on your socket directory are too loose; other\nusers may be able to read your cached credentials. Consider running:\n\n\tchmod 0700 ${dir}`, "FATAL");
    }
  } else {
    mkdirs(fs, dirname(dir));
    try {
      fs.mkdir(dir, 0o700);
    } catch (e) {
      if (!isErrno(e, "EEXIST")) throw fatal(`unable to mkdir '${dir}': ${strerror(e)}`, "FATAL");
    }
  }
  removeFile(fs, socket!);
  ctx.onExit(() => removeFile(fs, socket!));
  await serveCredentials(ctx, socket!, () => {
    ctx.out("ok\n");
    ctx.stdout.flush();
    // Let go of the pipes of whoever started us.
    for (const s of debug ? [ctx.stdout] : [ctx.stdout, ctx.stderr]) {
      if (s.fd === null) continue;
      fs.close(s.fd);
      fs.open("/dev/null", "r+");
    }
  });
  return 0;
}
