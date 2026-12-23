import { parseBool } from "../config/config.js";
import type { Repository } from "../repository.js";
import { remotesOf } from "../transport/remote.js";
import { openTransport, using } from "../transport/transport.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import type { Input } from "../util/io.js";
import { splitCommand } from "../util/quote.js";
import type { BatchPrinter } from "./batch.js";
import { isOid } from "./hash.js";

type Step = () => void | Promise<void>;

const NAMES = ["contents", "info", "flush", "mailmap", "remote-object-info"] as const;
const MAX_REMOTE_OBJECTS = 10000;

/** Next line of a request; a carriage return before the newline belongs to it. */
export function nextRequest(input: Input, term: number): BStr | null {
  const line = input.readRecord(term, true);
  if (line === null) return null;
  return term === 0 ? line.replace(/\0$/, "") : line.replace(/\r?\n$/, "");
}

/** Do what the lines on standard input say, one by one or, when they are queued, at every "flush". */
export async function runBatchCommands(repo: Repository, printer: BatchPrinter, o: { term: number; queue: boolean }): Promise<number> {
  const { stdin, stdout } = repo.ctx;
  const queue: Step[] = [];
  const run = async (): Promise<void> => {
    for (const step of queue.splice(0)) await step();
    stdout.flush();
  };
  for (;;) {
    if (!o.queue && !stdin.hasRecord(o.term)) stdout.flush();
    const line = nextRequest(stdin, o.term);
    if (line === null) break;
    if (line === "") throw fatal("empty command in input", "INVALID_ARGUMENT");
    if (/^[ \t\n\r]/.test(line)) throw fatal(`whitespace before command: '${line}'`, "INVALID_ARGUMENT");
    const name = NAMES.find((n) => line.startsWith(n));
    if (name === undefined) throw fatal(`unknown command: '${line}'`, "INVALID_ARGUMENT");
    const rest = line.slice(name.length);
    if (name === "flush") {
      if (rest !== "") throw fatal("flush takes no arguments", "INVALID_ARGUMENT");
      if (!o.queue) throw fatal("flush is only for --buffer mode", "INVALID_ARGUMENT");
      await run();
      continue;
    }
    if (rest[0] !== " ") throw fatal(`${name} requires arguments`, "INVALID_ARGUMENT");
    const step = stepFor(repo, printer, name, rest.slice(1));
    if (o.queue) queue.push(step);
    else await step();
  }
  if (!repo.ctx.envBool("GIT_TEST_CAT_FILE_NO_FLUSH_ON_EXIT", false)) await run();
  return 0;
}

function stepFor(repo: Repository, printer: BatchPrinter, name: Exclude<(typeof NAMES)[number], "flush">, arg: BStr): Step {
  switch (name) {
    case "contents": return () => printer.named(arg, "", true);
    case "info": return () => printer.named(arg, "", false);
    case "mailmap": return () => {
      const on = parseBool(arg);
      if (on === null) throw fatal(`mailmap: invalid boolean '${arg}'`, "INVALID_ARGUMENT");
      printer.useMailmap = on;
    };
    case "remote-object-info": return () => remoteInfo(repo, printer, arg);
  }
}

async function remoteInfo(repo: Repository, printer: BatchPrinter, arg: BStr): Promise<void> {
  const bad = (m: string): Error => fatal(m, "INVALID_ARGUMENT");
  const words = splitCommand(arg);
  if (words === null) throw bad("remote-object-info: failed to parse command line: unclosed quote");
  if (/[ \t]$/.test(arg)) words.push("");
  const [name, ...ids] = words;
  if (!name) throw bad("must supply valid remote when using remote-object-info");
  if (!ids.length) throw bad("remote-object-info requires objects");
  if (ids.length > MAX_REMOTE_OBJECTS) throw bad(`remote-object-info supports at most ${MAX_REMOTE_OBJECTS} objects`);
  const { hexsz } = repo.algo;
  const oids = ids.map((id) => {
    if (isOid(id.toLowerCase(), repo.algo)) return id.toLowerCase();
    if (/^[0-9a-f]{4,}$/i.test(id) && id.length < hexsz) throw bad(`remote-object-info does not support short oids, ${hexsz} characters required`);
    throw bad(`not a valid object name '${id}'`);
  });
  const remote = remotesOf(repo).get(name)!;
  const t = openTransport({ ctx: repo.ctx, config: repo.config, repo }, remote, remote.urls[0]!, { who: "git", uploadPack: remote.uploadPack ?? undefined });
  const infos = await using(t, () => t.objectInfo(oids, printer.remoteFields));
  oids.forEach((oid, i) => printer.remote(oid, infos[i]!));
}
