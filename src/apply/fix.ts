import type { WsRule } from "../diff/whitespace.js";
import type { BStr } from "../util/bytes.js";

/** Mend the whitespace errors of one line. */
export function fixLine(line: BStr, rule: WsRule): BStr {
  let end = line.endsWith("\n") ? "\n" : "";
  let text = end ? line.slice(0, -1) : line;
  if (rule.blankAtEol) {
    if (rule.crAtEol && end && text.endsWith("\r")) end = "\r\n";
    text = text.replace(/[ \t\r\n]+$/, "");
  }
  if (rule.incompleteLine && end === "") end = "\n";
  const indent = /^[ \t]*/.exec(text)![0];
  return (indent === "" ? "" : fixIndent(indent, rule)) + text.slice(indent.length) + end;
}

function fixIndent(indent: BStr, rule: WsRule): BStr {
  const { tabWidth } = rule;
  const spacesFirst = rule.spaceBeforeTab && indent.includes(" \t");
  if (rule.tabInIndent && !spacesFirst) {
    if (!indent.includes("\t")) return indent;
    let out = "";
    for (const c of indent) out += c === " " ? " " : " ".repeat(tabWidth - (out.length % tabWidth));
    return out;
  }
  const tooMany = rule.indentWithNonTab && indent.includes(" ".repeat(tabWidth));
  if (!spacesFirst && !tooMany) return indent;
  const upTo = tooMany ? indent.length : indent.lastIndexOf("\t") + 1;
  let out = "";
  let spaces = 0;
  for (const c of indent.slice(0, upTo)) {
    if (c === " " && ++spaces < tabWidth) continue;
    out += "\t";
    spaces = 0;
  }
  return out + " ".repeat(spaces) + indent.slice(upTo);
}
