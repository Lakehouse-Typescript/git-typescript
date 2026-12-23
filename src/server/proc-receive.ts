import { listHooks } from "../hook-list.js";
import { startHook, type HookStreamOptions } from "../hooks.js";
import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { PacketReader, PacketTrace, PacketWriter } from "../transport/pktline.js";
import type { BStr } from "../util/bytes.js";
import { missingValue } from "../config/config.js";
import { GitError, isErrno } from "../util/errors.js";
import { isDelete, type PushCommand } from "./push-commands.js";

interface HookRule {
  prefix: BStr;
  create: boolean;
  modify: boolean;
  remove: boolean;
  /** Match what does not have the prefix. */
  not: boolean;
}

/** receive.procReceiveRefs: which commands the proc-receive hook carries out. */
export class HookRules {
  private readonly rules: HookRule[];
  constructor(repo: Repository) {
    this.rules = repo.config.entries
      .filter((e) => e.key === "receive.procreceiverefs")
      .map((e) => {
        if (e.value === null) throw missingValue(e);
        const colon = e.value.indexOf(":");
        const mods = colon < 0 ? "" : e.value.slice(0, colon);
        const all = !/[adm]/.test(mods);
        return { prefix: e.value.slice(colon + 1).replace(/\/+$/, ""), create: all || mods.includes("a"), modify: all || mods.includes("m"), remove: all || mods.includes("d"), not: mods.includes("!") };
      });
  }
  covers(c: PushCommand): boolean {
    return this.rules.some((r) => {
      if (!(isDelete(c) ? r.remove : isNullOid(c.old) ? r.create : r.modify)) return false;
      const under = c.ref.startsWith(r.prefix) && (c.ref.length === r.prefix.length || c.ref[r.prefix.length] === "/");
      return under !== r.not;
    });
  }
}

const isHex = (s: BStr): boolean => /^[0-9a-f]{40,64}$/.test(s);

/** The hook could not be used; what went wrong has been said already. */
class HookFailure extends Error {}

/**
 * Hand the commands marked for it to the proc-receive hook and note its verdicts in them. False
 * when the hook failed as a whole.
 */
export async function runProcReceive(repo: Repository, all: readonly PushCommand[], o: { atomic: boolean; pushOptions: readonly BStr[] | null; hook: HookStreamOptions; error: (msg: BStr) => void }): Promise<boolean> {
  const { ctx } = repo;
  const [hook] = ctx.canSpawn ? listHooks({ ctx, config: repo.config, repo }, "proc-receive") : [];
  if (!hook) {
    o.error("cannot find hook 'proc-receive'");
    return false;
  }
  const { live, trace } = startHook(repo, hook, "proc-receive", [], o.hook, "pipe", "pipe");
  const noise = (async () => {
    if (live.stderr) for (let b = await live.stderr.read(); b !== null; b = await live.stderr.read()) await o.hook.onOutput!(b);
  })();
  const packets = new PacketTrace(ctx, "proc-receive");
  const reader = new PacketReader(live.stdout!, packets);
  reader.errPackets = false;
  const send = (w: PacketWriter): Promise<void> => live.stdin!.write(w.take());
  let ok = false;
  // The hook's own messages come first, whichever pipe is quicker.
  const complaints: BStr[] = [];
  const complain = (msg: BStr): void => void complaints.push(msg);
  try {
    const w = new PacketWriter(packets);
    const offered = [o.pushOptions && "push-options", o.atomic && "atomic"].filter((x) => x).join(" ");
    w.line(`version=1${offered ? "\0" + offered : ""}\n`).flush();
    const features = await agree(reader, () => send(w), complain);
    for (const c of all) if (c.toHook) w.line(`${c.old} ${c.new} ${c.ref}`);
    w.flush();
    if (o.pushOptions && features.has("push-options")) {
      for (const p of o.pushOptions) w.line(p);
      w.flush();
    }
    await send(w);
    await readVerdicts(reader, all, complain);
    ok = true;
  } catch (e) {
    if (!(e instanceof HookFailure || e instanceof GitError || isErrno(e, "EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED"))) throw e;
  }
  await live.stdin!.end().catch(() => {});
  reader.close();
  await noise;
  if (complaints.length) o.error(complaints.join("\n"));
  const { status } = await live.wait();
  trace.exit(live.pid, status);
  return ok;
}

async function agree(reader: PacketReader, greet: () => Promise<void>, error: (msg: BStr) => void): Promise<Set<BStr>> {
  let version = 0;
  const features = new Set<BStr>();
  try {
    await greet();
    for (;;) {
      const { text, mark } = await reader.line();
      if (mark === "eof") throw new HookFailure();
      if (text === null) break;
      const [head = "", rest = ""] = text.split("\0");
      if (/^version=\d+$/.test(head)) version = Number(head.slice(8));
      for (const f of rest.split(" ")) features.add(f);
    }
  } catch {
    error("fail to negotiate version with proc-receive hook");
    throw new HookFailure();
  }
  // Hooks may leave the version out, but not ask for a later one.
  if (version > 1) {
    error(`proc-receive version '${version}' is not supported`);
    throw new HookFailure();
  }
  return features;
}

async function readVerdicts(reader: PacketReader, commands: readonly PushCommand[], error: (msg: BStr) => void): Promise<void> {
  const known = new Map(commands.map((c) => [c.ref, c]));
  const open = new Set(commands.filter((c) => c.toHook));
  const verdicts = new Set<PushCommand>();
  let current: PushCommand | null = null;
  /** Said that an option belongs to nothing. */
  let strayed = false;
  /** An "ok" without options so far. */
  let bare = false;
  const complain = (msg: BStr): void => error(`proc-receive reported ${msg}`);
  for (;;) {
    const { text, mark } = await reader.line();
    if (mark === "eof") throw new HookFailure();
    if (text === null) break;
    const sp = text.indexOf(" ");
    if (sp < 0) {
      complain(`incomplete status line: '${text}'`);
      continue;
    }
    const verb = text.slice(0, sp);
    const rest = text.slice(sp + 1);
    if (verb === "option") {
      if (!current) {
        if (!strayed) complain("'option' without a matching 'ok/ng' directive");
        strayed = true;
        continue;
      }
      const at = rest.indexOf(" ");
      const key = at < 0 ? rest : rest.slice(0, at);
      const value = at < 0 ? "" : rest.slice(at + 1);
      if (key === "fall-through") {
        current.toHook = false;
        continue;
      }
      if (bare) current.outcomes.push({});
      bare = false;
      const report = current.outcomes.at(-1)!;
      if (key === "refname") report.ref = value;
      else if (key === "old-oid" && isHex(value)) report.old = value;
      else if (key === "new-oid" && isHex(value)) report.new = value;
      else if (key === "forced-update") report.forced = true;
      continue;
    }
    current = null;
    bare = false;
    const at = rest.indexOf(" ");
    const ref = at < 0 ? rest : rest.slice(0, at);
    if (verb !== "ok" && verb !== "ng") {
      complain(`bad status '${verb}' on ref '${ref}'`);
      continue;
    }
    const c = known.get(ref);
    if (!c?.toHook && !(c && verdicts.has(c))) {
      complain(`status on ${c ? "unexpected" : "unknown"} ref: ${ref}`);
      continue;
    }
    open.delete(c);
    verdicts.add(c);
    if (verb === "ng") c.problem = at < 0 ? "failed" : rest.slice(at + 1);
    else {
      current = c;
      bare = true;
    }
  }
  for (const c of open) if (c.problem === null) c.problem = "proc-receive failed to report status";
}
