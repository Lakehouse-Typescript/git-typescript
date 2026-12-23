import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { mailInfoText, readMail } from "../mail/mailinfo.js";
import { isQuotedCr, mailSettings } from "../mail/settings.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { ExitError, strerror } from "../util/errors.js";
import { configOf } from "./apply.js";

export function mailinfo(c: Invocation): number {
  const { ctx } = c;
  const rules = mailSettings(ctx, configOf(c));
  const charset = rules.charset;
  const options = new Options(ctx, ["git mailinfo [<options>] <msg> <patch> < mail >info"])
    .flag("k", "keep subject", () => (rules.keepSubject = true))
    .flag("b", "keep non patch brackets in subject", () => (rules.keepBrackets = true))
    .bool("m,message-id", "copy Message-ID to the end of commit message", (on) => (rules.messageId = on))
    .flag("u", "re-code metadata to i18n.commitEncoding", () => (rules.charset = charset))
    .flag("n", "disable charset re-coding of metadata", () => (rules.charset = null))
    .str("encoding", "encoding", "re-code metadata to this encoding", () => (rules.charset = null), { noNeg: true })
    .bool("scissors", "use scissors", (on) => (rules.scissors = on))
    .str("quoted-cr", "action", "action when quoted CR is found", (v) => {
      if (!isQuotedCr(v!)) {
        ctx.error(`bad action '${v}' for '--quoted-cr'`);
        throw new ExitError(129);
      }
      rules.quotedCr = v;
    }, { noNeg: true })
    .bool("inbody-headers", "use headers in message's body", (on) => (rules.inBodyHeaders = on), { hidden: true });
  const files = options.parse(c.args);
  if (files.length !== 2) throw options.usageError();

  const write = (file: BStr, text: BStr): void => {
    try {
      ctx.fs.writeFile(ctx.abs(file), unbin(text));
    } catch (e) {
      ctx.err(`${file}: ${strerror(e)}\n`);
      throw new ExitError(1);
    }
  };
  for (const file of files) write(file, "");
  const mail = readMail(ctx, bin(ctx.stdin.readAll()), rules, files[1]!);
  write(files[0]!, mail.message);
  write(files[1]!, mail.patch);
  if (!mail.empty) ctx.out(mailInfoText(mail));
  return mail.failed ? 1 : 0;
}
