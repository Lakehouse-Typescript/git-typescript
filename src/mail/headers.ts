import { trimBytes, type BStr } from "../util/bytes.js";

/** The rules for single header lines of a mail. */

export interface Author {
  name: BStr;
  email: BStr;
}

export const collapseBlanks = (s: BStr): BStr => s.replace(/[ \t\n\r]+/g, " ");

/** "Name: …", or the line a mailbox starts a message with. */
export function isHeaderLine(line: BStr): boolean {
  return /^(?:>?From |[!-9;-~]*:)/.test(line);
}

/** Takes quotes away, and backslashes from what they protect; comments stay. */
function unquote(s: BStr): BStr {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    let c = s[i]!;
    if (c === "\\" && (quoted || depth)) c = s[++i] ?? "";
    else if (quoted) {
      if (c === '"') {
        quoted = false;
        continue;
      }
    } else if (c === "(") depth++;
    else if (c === ")" && depth) depth--;
    else if (c === '"' && !depth) {
      quoted = true;
      continue;
    }
    out += c;
  }
  return out;
}

export function readAuthor(value: BStr): Author {
  const s = unquote(value);
  const sign = s.indexOf("@");
  if (sign < 0) {
    const m = /^([^<]*)<([^>]*)>/.exec(value);
    const email = collapseBlanks(m?.[2] ?? "");
    return { name: m ? saneName(trimBytes(m[1]!), email) : "", email };
  }
  let from = sign;
  while (from > 0 && !/[ \t\n\r<]/.test(s[from - 1]!)) from--;
  let to = from;
  while (to < s.length && !/[ \t\n\r>]/.test(s[to]!)) to++;
  const email = s.slice(from, to);
  const name = trimBytes(`${s.slice(0, s[from - 1] === "<" ? from - 1 : from)} ${s.slice(s[to] === ">" ? to + 1 : to)}`);
  return { name: saneName(name.startsWith("(") && name.endsWith(")") ? name.slice(1, -1) : name, email), email };
}

/** The address stands in for a name that is missing or looks wrong. */
function saneName(name: BStr, email: BStr): BStr {
  name = collapseBlanks(name);
  return name === "" || name.length > 60 || /[<>@]/.test(name) ? email : name;
}

export function cleanSubject(subject: BStr, onlyPatch: boolean): BStr {
  let kept = "";
  let s = subject;
  for (;;) {
    const lead = /^(?:[ \t\n\r:]|re:(?=[^]))+/i.exec(s);
    if (lead) s = s.slice(lead[0].length);
    const bracket = /^\[[^\]]*\]/.exec(s)?.[0];
    if (bracket === undefined) return trimBytes(kept + s);
    s = s.slice(bracket.length);
    if (onlyPatch && !bracket.includes("PATCH")) {
      kept += bracket;
      if (/^[ \t\n\r]/.test(s)) {
        kept += s[0];
        s = s.slice(1);
      }
    }
  }
}

const isBlank = (c: string): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";

/** A line such as "-- >8 --": mostly dashes and scissors, with little text beside them. */
export function isScissors(line: BStr): boolean {
  let first = -1;
  let last = -1;
  let marks = 0;
  let gaps = 0;
  let scissors = 0;
  let inMarks = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (isBlank(c)) {
      if (inMarks) {
        marks++;
        gaps++;
      }
      continue;
    }
    if (first < 0) first = i;
    last = i;
    const pair = line.slice(i, i + 2);
    if (pair === ">8" || pair === "8<" || pair === ">%" || pair === "%<") {
      inMarks = true;
      marks += 2;
      scissors++;
      i++;
    } else {
      inMarks = c === "-";
      if (inMarks) marks++;
    }
  }
  const width = last - first + 1;
  return scissors > 0 && width >= 8 && width < marks * 3 && gaps * 2 < marks;
}
