import type { Invocation } from "../cli/command.js";
import { isUsageRequest, USAGE } from "../cli/options.js";
import { childEnv } from "../cli/main.js";
import type { Context } from "../context.js";
import type { ByteSource } from "../platform/types.js";
import { pkt } from "../transport/pktline.js";
import { unbin, type BStr } from "../util/bytes.js";
import { ExitError, fatal, strerror } from "../util/errors.js";

/** Serve a helper's commands until one of them makes a connection. */
async function untilConnected(ctx: Context, connect: (service: BStr) => Promise<number>, unknown: (command: BStr) => Error): Promise<number> {
  for (let l = ctx.stdin.readLine(); l !== null; l = ctx.stdin.readLine()) {
    if (l === "capabilities") ctx.out("*connect\n\n");
    else if (l.startsWith("connect ")) {
      ctx.out("\n");
      ctx.stdout.flush();
      return connect(l.slice(8));
    } else throw unknown(l);
    ctx.stdout.flush();
  }
  return 0;
}

function twoWords(c: Invocation, name: string): [BStr, BStr] {
  if (c.args.length === 2) return [c.args[0]!, c.args[1]!];
  const text = `usage: git ${name} <remote> <url>\n`;
  if (isUsageRequest(c.args)) {
    c.ctx.out(text);
    throw new ExitError(0);
  }
  c.ctx.err(text);
  throw new ExitError(USAGE);
}

/** What comes from whoever talks to us, starting with what was read ahead. */
function incoming(ctx: Context): ByteSource {
  const { fd } = ctx.stdin;
  const ahead = ctx.stdin.ahead();
  const more = fd === null ? null : ctx.platform.processes!.attach(fd, "r").source;
  let first = ahead.length > 0;
  return {
    read: () => {
      if (first) {
        first = false;
        return Promise.resolve(ahead);
      }
      return more ? more.read() : Promise.resolve(null);
    },
    close: () => more?.close(),
  };
}

export async function remoteExt(c: Invocation): Promise<number> {
  const { ctx } = c;
  const [, template] = twoWords(c, "remote-ext");
  return untilConnected(
    ctx,
    (service) => runTemplate(ctx, template, service),
    () => {
      ctx.err("Bad command");
      return new ExitError(1);
    },
  );
}

async function runTemplate(ctx: Context, template: BStr, service: BStr): Promise<number> {
  const plain = service.startsWith("git-") ? service.slice(4) : service;
  const { argv, repo, vhost } = expand(template, service, plain);
  const { processes } = ctx.platform;
  if (!processes) throw fatal("cannot run commands: this platform has no processes", "UNSUPPORTED");
  if (argv[0] === "") {
    ctx.error("cannot run : No such file or directory");
    throw fatal("Can't run specified command");
  }
  const { stdout, stderr } = ctx;
  const t = ctx.traceChild(argv, {});
  const child = processes.spawn(argv, {
    cwd: ctx.cwd,
    env: { ...childEnv(ctx), GIT_EXT_SERVICE: service, GIT_EXT_SERVICE_NOPREFIX: plain },
    stdin: "pipe",
    stdout: stdout.fd === null ? "pipe" : { fd: stdout.fd },
    stderr: stderr.fd === null ? "ignore" : { fd: stderr.fd },
  });
  if (child.pid === -1) {
    const why = await child.wait().then(() => "", strerror);
    if (argv[0]!.includes("/")) ctx.report("fatal: ", `cannot exec '${argv[0]!}': ${why}`);
    else ctx.error(`cannot run ${argv[0]!}: ${why}`);
    throw fatal("Can't run specified command");
  }
  const input = incoming(ctx);
  const gone = child.wait();
  const feed = async (): Promise<void> => {
    if (repo !== null) await child.stdin!.write(unbin(pkt(`${service} ${repo}\0${vhost === null ? "" : `host=${vhost}\0`}`)));
    for (let b = await input.read(); b !== null; b = await input.read()) await child.stdin!.write(b);
    await child.stdin!.end();
  };
  // Once it is gone nobody cares about what else we are told.
  const fed = feed().catch(() => {});
  if (child.stdout) for (let b = await child.stdout.read(); b !== null; b = await child.stdout.read()) stdout.write(b);
  const { status } = await gone;
  input.close();
  await fed;
  t.exit(child.pid, status);
  return status;
}

/** Fill in the placeholders of the command. */
function expand(template: BStr, service: BStr, plain: BStr): { argv: BStr[]; repo: BStr | null; vhost: BStr | null } {
  const argv: BStr[] = [];
  let repo: BStr | null = null;
  let vhost: BStr | null = null;
  for (let at = 0; at < template.length; at++) {
    let word = "";
    let to: "G" | "V" | null = null;
    const start = at;
    for (; at < template.length && template[at] !== " "; at++) {
      if (template[at] !== "%") {
        word += template[at]!;
        continue;
      }
      const c = template[++at];
      if (c === undefined) throw fatal("remote-ext command has incomplete placeholder", "INVALID_ARGUMENT");
      if (c === " " || c === "%") word += c;
      else if (c === "s") word += plain;
      else if (c === "S") word += service;
      else if ((c === "G" || c === "V") && at === start + 1) to = c;
      else throw fatal(`Bad remote-ext placeholder '%${c}'.`, "INVALID_ARGUMENT");
    }
    if (to === "G") repo = word;
    else if (to === "V") vhost = word;
    else argv.push(word);
  }
  if (!argv.length) throw fatal("command is empty", "INVALID_ARGUMENT");
  return { argv, repo, vhost };
}

export async function remoteFd(c: Invocation): Promise<number> {
  const { ctx } = c;
  const [, address] = twoWords(c, "remote-fd");
  const m = /^([+-]?[0-9]+)(?:,[ \t]*([+-]?[0-9]+))?(?:\/|$)/.exec(address);
  if (!m) throw fatal("Bad URL syntax", "INVALID_ARGUMENT");
  const [from, to] = [Number(m[1]), Number(m[2] ?? m[1])];
  return untilConnected(
    ctx,
    () => relay(ctx, from, to),
    (command) => fatal(`Bad command: ${command}`, "PROTOCOL_ERROR"),
  );
}

async function relay(ctx: Context, from: number, to: number): Promise<number> {
  const { processes } = ctx.platform;
  if (!processes) throw fatal("cannot use descriptors on this platform", "UNSUPPORTED");
  const input = incoming(ctx);
  try {
    const theirs = processes.attach(from, from === to ? "rw" : "r");
    const sink = from === to ? theirs.sink : processes.attach(to, "w").sink;
    const out = async (): Promise<void> => {
      for (let b = await input.read(); b !== null; b = await input.read()) await sink.write(b);
      await sink.end();
    };
    const sent = out();
    for (let b = await theirs.source.read(); b !== null; b = await theirs.source.read()) {
      ctx.stdout.write(b);
      ctx.stdout.flush();
    }
    input.close();
    await sent.catch(() => {});
    theirs.close();
  } catch (e) {
    ctx.error(`read(remote input) failed: ${strerror(e)}`);
    ctx.error("Program to git copy thread failed");
    throw fatal("Copying data between file descriptors failed");
  }
  return 0;
}
