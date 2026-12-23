import type { BStr } from "./bytes.js";
import { fatal } from "./errors.js";

/**
 * Text with "%(field)", "%%", "%n" and "%xNN" in it, taken apart once. `field`
 * returns null for names it does not know. A `lenient` format knows only the
 * first two, and takes any other "%" for itself.
 */
export function fieldFormat<T>(format: BStr, command: string, field: (name: BStr) => ((x: T) => BStr) | null, lenient = false): (x: T) => BStr {
  const parts: (BStr | ((x: T) => BStr))[] = [];
  let text = "";
  for (let at = 0; ; ) {
    const i = format.indexOf("%", at);
    text += format.slice(at, i < 0 ? undefined : i);
    if (i < 0) break;
    const hex = /^x([0-9a-fA-F]{2})/.exec(format.slice(i + 1, i + 4));
    const next = format[i + 1];
    if (next === "%" || (next === "n" && !lenient)) {
      text += next === "n" ? "\n" : "%";
      at = i + 2;
    } else if (lenient && next !== "(") {
      text += "%";
      at = i + 1;
    } else if (hex) {
      text += String.fromCharCode(parseInt(hex[1]!, 16));
      at = i + 4;
    } else {
      const rest = format.slice(i + 1);
      const end = rest.indexOf(")");
      if (rest[0] !== "(") throw fatal(`bad ${command} format: element '${rest}' does not start with '('`);
      if (end < 0) throw fatal(`bad ${command} format: element '${rest}' does not end in ')'`);
      const f = field(rest.slice(1, end));
      if (!f) throw fatal(`bad ${command} format: %${rest.slice(0, end + 1)}`);
      if (text !== "") parts.push(text);
      parts.push(f);
      text = "";
      at = i + end + 2;
    }
  }
  if (text !== "") parts.push(text);
  return (x) => {
    let out = "";
    for (const p of parts) out += typeof p === "string" ? p : p(x);
    return out;
  };
}
