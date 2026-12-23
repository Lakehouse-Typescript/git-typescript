import type { Ident } from "../ident.js";
import type { BStr } from "../util/bytes.js";
import { parseTrailers, type TrailerConfig } from "./trailers.js";

export interface SignoffOptions {
  /** Add nothing when the person signed off anywhere in the trailers, not only on the last line. */
  once?: boolean;
}

/** Add a Signed-off-by line below the message, joining the trailers that are there. */
export function signOff(message: BStr, who: Pick<Ident, "name" | "email">, config: TrailerConfig, o: SignoffOptions = {}): BStr {
  const line = `Signed-off-by: ${who.name} <${who.email}>`;
  const { start, end, lines } = parseTrailers(message, config, false);
  if (end === 0) return `\n\n${line}\n${message === "\n" ? "" : message}`;
  const body = message[end - 1] === "\n" ? message.slice(0, end) : `${message.slice(0, end)}\n`;
  const rest = message.slice(end);
  const signed = lines.map((l) => (l.raw + "\n").startsWith(line + "\n"));
  if (body === line + "\n" || (o.once ? signed.includes(true) : signed[signed.length - 1])) return body + rest;
  return `${body}${start === end ? "\n" : ""}${line}\n${rest}`;
}
