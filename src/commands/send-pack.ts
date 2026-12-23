import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import type { Repository } from "../repository.js";
import { inputSource } from "../server/wire.js";
import { protectedConfig } from "../setup.js";
import { StdioChannel, type Channel } from "../transport/channel.js";
import { openSession, type Session } from "../transport/native.js";
import { preferredVersion } from "../transport/connect.js";
import { PacketReader, PacketTrace, PacketWriter } from "../transport/pktline.js";
import { noteTracking } from "../transport/push.js";
import { checkPush, parseLease, type Lease } from "../transport/push-check.js";
import { findSources, matchPush, type PushUpdate } from "../transport/push-match.js";
import { PushTable } from "../transport/push-report.js";
import { parseRefspecs } from "../transport/refspec.js";
import { readGreeting, type RemoteRef } from "../transport/remote-refs.js";
import { remotesOf } from "../transport/remote.js";
import { sendPack as run } from "../transport/send-pack.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { configuredSigning, parseSigning } from "./push.js";

const USAGE = [
  `git send-pack [--mirror] [--dry-run] [--force]
              [--receive-pack=<git-receive-pack>]
              [--verbose] [--thin] [--atomic]
              [--[no-]signed | --signed=(true|false|if-asked)]
              [<host>:]<directory> (--all | <ref>...)`,
];

export async function sendPack(c: Invocation & { repo: Repository }): Promise<number> {
  const { ctx } = c;
  const config = c.maybeRepo?.config ?? protectedConfig(ctx);
  const o = {
    verbosity: 0, program: "git-receive-pack", remote: null as BStr | null, all: false, dryRun: false, mirror: false, force: false, signed: configuredSigning(ctx, config), options: [] as BStr[],
    progress: false, thin: false, atomic: false, stateless: false, stdin: false, helper: false, leases: [] as Lease[], ifIncludes: false,
  };
  const cli = new Options(ctx, USAGE)
    .verbosity(() => o.verbosity, (n) => (o.verbosity = n))
    .str("receive-pack", "receive-pack", "receive pack program", (v) => (o.program = v ?? "git-receive-pack"))
    .str("exec", "receive-pack", "receive pack program", (v) => (o.program = v ?? "git-receive-pack"))
    .str("remote", "remote", "remote name", (v) => (o.remote = v))
    .bool("all", "push all refs", (v) => (o.all = v))
    .bool("n,dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("mirror", "mirror all refs", (v) => (o.mirror = v))
    .bool("f,force", "force updates", (v) => (o.force = v))
    .opt("signed", "(yes|no|if-asked)", "GPG sign the push", (v, off) => (o.signed = off ? "no" : v === null ? "yes" : parseSigning(v)), { hint: "(yes|no|if-asked)" })
    .str("push-option", "server-specific", "option to transmit", (v) => (v === null ? (o.options = []) : o.options.push(v)))
    .bool("progress", "force progress reporting", (v) => (o.progress = v))
    .bool("thin", "use thin pack", (v) => (o.thin = v))
    .bool("atomic", "request atomic transaction on remote side", (v) => (o.atomic = v))
    .bool("stateless-rpc", "use stateless RPC protocol", (v) => (o.stateless = v))
    .bool("stdin", "read refs from stdin", (v) => (o.stdin = v))
    .bool("helper-status", "print status from remote helper", (v) => (o.helper = v))
    .opt("force-with-lease", "<refname>:<expect>", "require old value of ref to be at this value", (v, off) => (off ? (o.leases = []) : o.leases.push(parseLease(c.repo, v))), { hint: "<refname>:<expect>" })
    .bool("force-if-includes", "require remote updates to be integrated locally", (v) => (o.ifIncludes = v));
  const [url, ...refs] = cli.parse(c.args);
  const { repo } = c;
  if (url === undefined) throw cli.usageError();
  if (o.stdin) refs.push(...(await readRefs(c, o.stateless)));
  if ((refs.length && (o.all || o.mirror)) || (o.all && o.mirror)) throw cli.usageError();
  const remote = o.remote === null ? null : remotesOf(repo).get(o.remote);
  if (remote && !remote.urls.includes(url) && !remote.pushUrls.includes(url)) throw fatal(`Destination ${url} is not a uri for ${o.remote!}`, "INVALID_ARGUMENT");

  const who = "send-pack";
  let session: Session;
  if (o.stateless) {
    const channel = new StdioChannel(ctx, new PacketTrace(ctx, who));
    session = { channel, greeting: await readGreeting(channel.reader, { push: true }) };
  } else {
    const version = preferredVersion(ctx, config);
    session = await openSession(ctx, url, { config, service: "git-receive-pack", program: o.program, version: version === 2 ? 0 : version, verbose: o.verbosity > 0, cwd: repo.top, who });
  }
  const { channel, greeting } = session;
  try {
    const theirs = greeting.refs;
    const specs = o.mirror ? ["+refs/*:refs/*"] : o.all ? ["refs/heads/*"] : refs.length ? refs : [":"];
    const parsed = parseRefspecs(specs, "push");
    const sources = findSources(repo, parsed);
    const updates = sources && matchPush(repo, theirs, parsed, sources, { mirror: o.mirror, force: o.force });
    if (!updates) {
      await hangUp(channel);
      return 255;
    }
    checkPush(repo, updates, { leases: o.leases, ifIncludes: o.ifIncludes, tracking: remote?.fetchSpecs ?? [], canDelete: greeting.caps.has("delete-refs") });
    const sends = !o.dryRun && updates.some((u) => u.status === "none");
    const sent = await run(repo, channel, greeting, updates, { who, url, quiet: o.verbosity < 0, progress: o.progress, thin: o.thin, dryRun: o.dryRun, atomic: o.atomic, signed: o.signed, pushOptions: o.options });
    if (!sent && !theirs.length && !updates.length) {
      await hangUp(channel);
      return 128;
    }
    if (o.helper) for (const line of helperStatus(theirs, updates)) ctx.out(line);
    if (!channel.stateless) {
      if (!sends || updates.some((u) => u.status === "atomic")) await channel.send(new PacketWriter(channel.reader.trace).flush().take());
      await channel.finish();
    }
    const status = await channel.close();
    const ok = sent && status === 0 && updates.every((u) => u.status === "ok" || u.status === "up-to-date");
    if (!o.helper) new PushTable(repo, url, { verbose: o.verbosity !== 0, porcelain: false, updates }).print();
    if (!o.dryRun && remote) for (const u of updates) if (u.status === "ok" || u.status === "up-to-date") noteTracking(repo, remote, u, o.verbosity > 0);
    if (ok && !o.helper && updates.every((u) => u.status === "up-to-date")) ctx.err("Everything up-to-date\n");
    return !sent ? 255 : ok ? 0 : 1;
  } catch (e) {
    await hangUp(channel).catch(() => {});
    throw e;
  }
}

/** Leave without having asked for anything. */
async function hangUp(channel: Channel): Promise<void> {
  await channel.finish();
  await channel.close();
}

/** Refspecs on standard input: one a line, or one a packet. */
async function readRefs(c: Invocation, packets: boolean): Promise<BStr[]> {
  const { ctx } = c;
  if (!packets) return bin(ctx.stdin.readAll()).split("\n").filter((l) => l !== "");
  const reader = new PacketReader(inputSource(ctx.stdin), new PacketTrace(ctx, "send-pack"));
  const out: BStr[] = [];
  for (;;) {
    const l = await reader.line();
    if (l.text === null) return out;
    out.push(l.text);
  }
}

const REASONS: Partial<Record<PushUpdate["status"], BStr>> = {
  "non-fast-forward": "non-fast forward",
  "fetch-first": "fetch first",
  "needs-force": "needs force",
  "already-exists": "already exists",
  stale: "stale info",
  "updated-since": "remote ref updated since checkout",
  shallow: "new shallow roots not allowed",
  waiting: "expecting report",
};

/** The outcome in the form that a remote helper reports it. */
function* helperStatus(theirs: readonly RemoteRef[], updates: readonly PushUpdate[]): Generator<BStr> {
  const names = new Set([...theirs.map((r) => r.name), ...updates.map((u) => u.name)]);
  for (const name of names) {
    const u = updates.find((x) => x.name === name);
    if (!u) yield `error ${name} no match\n`;
    else if (u.status === "ok" && u.reports.length) {
      for (const r of u.reports) {
        yield `ok ${name}\n`;
        if (r.name !== undefined) yield `option refname ${r.name}\n`;
        if (r.old !== undefined) yield `option old-oid ${r.old}\n`;
        if (r.new !== undefined) yield `option new-oid ${r.new}\n`;
        if (r.forced) yield "option forced-update\n";
      }
    } else if (u.status === "ok") yield `ok ${name}\n`;
    else if (u.status === "up-to-date") yield `ok ${name} up to date\n`;
    else if (u.status !== "atomic") {
      const why = u.status === "refused" ? u.message : REASONS[u.status];
      yield `error ${name}${why ? ` ${why}` : ""}\n`;
    }
  }
}
