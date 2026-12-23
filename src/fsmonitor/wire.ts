import { MAX_DATA, pkt } from "../transport/pktline.js";
import type { BStr } from "../util/bytes.js";

/** A request or an answer: one text over as many packets as it takes, and a flush packet. */
export function frame(text: BStr): BStr {
  const parts: BStr[] = [];
  for (let at = 0; at < text.length; at += MAX_DATA) parts.push(pkt(text.slice(at, at + MAX_DATA)));
  return parts.join("") + "0000";
}

/** The text of a message, or null while its end is missing. */
export function unframe(message: BStr): BStr | null {
  let text = "";
  for (let at = 0; ; ) {
    const n = parseInt(message.slice(at, at + 4), 16);
    if (n === 0) return text;
    if (!(n >= 4) || at + n > message.length) return null;
    text += message.slice(at + 4, at + n);
    at += n;
  }
}
