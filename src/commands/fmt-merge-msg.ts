import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { DEFAULT_LOG_ENTRIES, logEntries, mergeMessage } from "../revision/merge-message.js";
import { bin, type BStr } from "../util/bytes.js";
import { fatal, strerror } from "../util/errors.js";

export function fmtMergeMsg(c: Invocation): number {
  const { ctx, repo } = c;
  let log: number | null = null;
  let message: BStr | null = null;
  let into: BStr | null = null;
  let file: BStr | null = null;
  const p = new Options(ctx, ["git fmt-merge-msg [-m <message>] [--log[=<n>] | --no-log] [--file <file>]"]);
  const setLog = (v: BStr | null, off: boolean, how: Parameters<Options["number"]>[1]): void => void (log = off ? 0 : v === null ? DEFAULT_LOG_ENTRIES : p.number(v, how));
  p.opt("log", "n", "populate log with at most <n> entries from shortlog", setLog)
    .opt("summary", "n", "alias for --log (deprecated)", setLog, { hidden: true })
    .str("m,message", "text", "use <text> as start of message", (v) => (message = v))
    .str("into-name", "name", "use <name> instead of the real target branch", (v) => (into = v))
    .str("F,file", "file", "file to read from", (v) => (file = v));
  if (p.parse(c.args).length) throw p.usageError();
  let list: BStr;
  if (file === null || file === "-") list = bin(ctx.stdin.readAll());
  else {
    try {
      list = bin(ctx.fs.readFile(ctx.abs(file)));
    } catch (e) {
      throw fatal(`cannot open '${file as BStr}': ${strerror(e)}`);
    }
  }
  const configured = logEntries(repo);
  ctx.out(mergeMessage(repo, list, { message, log: log ?? configured, into, credits: true }));
  return 0;
}
