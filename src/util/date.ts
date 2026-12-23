import type { Platform } from "../platform/types.js";
import type { BStr } from "./bytes.js";

/** A moment with the zone it was written in: seconds since 1970 and minutes east of UTC. */
export interface GitDate {
  time: number;
  tz: number;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MON3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY3 = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_FULL = MONTHS.map((m) => m[0]!.toUpperCase() + m.slice(1));
const DAY_FULL = DAYS.map((m) => m[0]!.toUpperCase() + m.slice(1));

/** Hours east of UTC for zone names, and whether they are already summer time. */
const ZONES: Record<string, [number, number]> = {
  IDLW: [-12, 0], NT: [-11, 0], CAT: [-10, 0], HST: [-10, 0], HDT: [-10, 1], YST: [-9, 0], YDT: [-9, 1], PST: [-8, 0], PDT: [-8, 1],
  MST: [-7, 0], MDT: [-7, 1], CST: [-6, 0], CDT: [-6, 1], EST: [-5, 0], EDT: [-5, 1], AST: [-3, 0], ADT: [-3, 1], WAT: [-1, 0],
  GMT: [0, 0], UTC: [0, 0], Z: [0, 0], WET: [0, 0], BST: [0, 1], CET: [1, 0], MET: [1, 0], MEWT: [1, 0], MEST: [1, 1], CEST: [1, 1],
  MESZ: [1, 1], FWT: [1, 0], FST: [1, 1], EET: [2, 0], EEST: [2, 1], WAST: [7, 0], WADT: [7, 1], CCT: [8, 0], JST: [9, 0],
  EAST: [10, 0], EADT: [10, 1], GST: [10, 0], NZT: [12, 0], NZST: [12, 0], NZDT: [12, 1], IDLE: [12, 0],
};

/** What date parsing and printing need from outside. */
export interface Clock {
  /** Current time in seconds. */
  now(): number;
  /** Minutes east of UTC in the local zone at a moment. */
  offset(epochSec: number): number;
}

export function clockFor(platform: Platform, env: Record<string, BStr>): Clock {
  return {
    now() {
      const fake = env["GIT_TEST_DATE_NOW"];
      return fake ? Number(fake) : Math.floor(platform.now() / 1000);
    },
    offset: (t) => platform.tzOffset(t, env["TZ"]),
  };
}

const TIME_MAX = 4102444800; // start of 2100, where git stops trusting written-out dates
const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

export function formatTz(tz: number): string {
  const a = Math.abs(tz);
  return (tz < 0 ? "-" : "+") + pad(Math.floor(a / 60)) + pad(a % 60);
}

/** "+0130" to 90. */
export function parseTz(s: string): number {
  const n = parseInt(s, 10) || 0;
  const a = Math.abs(n);
  const v = Math.floor(a / 100) * 60 + (a % 100);
  return n < 0 ? -v : v;
}

function prefixOf(word: string, name: string): boolean {
  return word.length >= 3 && name.startsWith(word.toLowerCase());
}

interface Tm {
  year: number;
  mon: number;
  day: number;
  hour: number;
  min: number;
  sec: number;
}

function setDate(tm: Tm, year: number, mon: number, day: number, clock: Clock | null, strictFuture: boolean): boolean {
  if (mon < 1 || mon > 12 || day < 1 || day > 31) return false;
  if (year !== -1) {
    if (year >= 1970 && year < 2100) {
      // as written
    } else if (year > 70 && year < 100) year += 1900;
    else if (year < 38 && year >= 0) year += 2000;
    else return false;
  }
  if (year === -1 || !strictFuture || !clock) {
    if (year === -1 && !clock) return false;
    tm.year = year;
    tm.mon = mon - 1;
    tm.day = day;
    return true;
  }
  // Ambiguous orders are read the way that does not land far in the future.
  if (Date.UTC(year, mon - 1, day) / 1000 > clock.now() + 10 * 86400) return false;
  tm.year = year;
  tm.mon = mon - 1;
  tm.day = day;
  return true;
}

/** Three numbers (or two) separated by "-", "/" or ".". */
function dateTriple(a: number, sep: string, b: number, c: number, tm: Tm, clock: Clock | null): boolean {
  if (a > 70) {
    // yyyy-mm-dd, then yyyy-dd-mm
    if (setDate(tm, a, b, c, null, false)) return true;
    if (setDate(tm, a, c, b, null, false)) return true;
  }
  if (sep !== ".") {
    if (setDate(tm, c, a, b, clock, true)) return true;
    // dd/mm/yy only when the American reading is impossible
    if (setDate(tm, c, b, a, clock, true)) return true;
    return setDate(tm, c, a, b, null, false) || setDate(tm, c, b, a, null, false);
  }
  return setDate(tm, c, b, a, clock, true) || setDate(tm, c, a, b, clock, true) || setDate(tm, c, b, a, null, false);
}

/** Strict parsing of the documented formats. Null when the text is not a complete date. */
export function parseDate(text: BStr, clock: Clock): GitDate | null {
  let m = /^@(\d+) ([+-]\d{4})\s*$/.exec(text);
  if (m) return { time: Number(m[1]), tz: parseTz(m[2]!) };
  const tm: Tm = { year: -1, mon: -1, day: -1, hour: -1, min: -1, sec: -1 };
  let tz: number | null = null;
  let stamp: number | null = null;
  let s = text;
  const eat = (n: number): void => {
    s = s.slice(n);
  };
  while (s !== "" && s[0] !== "\n") {
    if ((m = /^[A-Za-z]+/.exec(s))) {
      const w = m[0];
      const mon = MONTHS.findIndex((x) => prefixOf(w, x));
      const day = DAYS.findIndex((x) => prefixOf(w, x));
      const zone = ZONES[w.toUpperCase()];
      const up = w.toUpperCase();
      if (mon >= 0) {
        tm.mon = mon;
        eat(w.length);
      } else if (day >= 0) {
        eat(w.length);
      } else if (zone) {
        tz ??= (zone[0] + zone[1]) * 60;
        eat(w.length);
      } else if (up === "PM" || up === "AM") {
        if (tm.hour >= 0) tm.hour = (tm.hour % 12) + (up === "PM" ? 12 : 0);
        eat(2);
      } else if (up.startsWith("T") && /^T\d/i.test(s) && tm.hour < 0) {
        eat(1);
        const t = /^(\d{2})(\d{2})?(\d{2})?(?:\.\d+)?(?![\d:])/.exec(s);
        if (t) {
          tm.hour = Number(t[1]);
          tm.min = Number(t[2] ?? 0);
          tm.sec = Number(t[3] ?? 0);
          eat(t[0].length);
        }
      } else {
        eat(w.length);
      }
      continue;
    }
    if ((m = /^\d+/.exec(s))) {
      const digits = m[0];
      const num = Number(digits);
      if (num >= 100000000 && digits.length >= 9 && tm.year < 0 && stamp === null) {
        stamp = num;
        eat(digits.length);
        continue;
      }
      if ((m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?/.exec(s))) {
        const [h, mi, se] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
        if (h < 25 && mi < 60 && se <= 60) {
          tm.hour = h;
          tm.min = mi;
          tm.sec = se;
          eat(m[0].length);
          continue;
        }
      }
      if ((m = /^(\d+)([-/.])(\d+)\2(\d+)/.exec(s))) {
        if (dateTriple(Number(m[1]), m[2]!, Number(m[3]), Number(m[4]), tm, clock)) {
          eat(m[0].length);
          continue;
        }
      }
      if (digits.length === 8 && tm.year < 0) {
        const y = Number(digits.slice(0, 4));
        const mo = Number(digits.slice(4, 6));
        const d = Number(digits.slice(6));
        if (y > 1900 && y < 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
          tm.year = y;
          tm.mon = mo - 1;
          tm.day = d;
          eat(8);
          continue;
        }
      }
      if (digits.length === 4 && num > 1900 && num < 2100) {
        if (tm.year < 0) tm.year = num;
      } else if (num > 0 && num < 32 && tm.day < 0) {
        tm.day = num;
      } else if (digits.length === 2 && tm.year < 0) {
        if (num < 10 && tm.day >= 0) tm.year = num + 2000;
        else if (num >= 70) tm.year = num + 1900;
        else if (num > 0 && num < 13 && tm.mon < 0) tm.mon = num - 1;
      } else if (num > 0 && num < 13 && tm.mon < 0) {
        tm.mon = num - 1;
      }
      eat(digits.length);
      continue;
    }
    if ((m = /^([+-])(\d+)(?::(\d{2}))?/.exec(s)) && (tm.hour >= 0 || stamp !== null)) {
      const d = m[2]!;
      let h: number;
      let mi: number;
      if (d.length <= 2) {
        h = Number(d);
        mi = Number(m[3] ?? 0);
      } else {
        h = Math.floor(Number(d) / 100);
        mi = Number(d) % 100;
      }
      // One digit is not a zone, and nowhere is more than a day away.
      if (d.length >= 2 && mi < 60 && h < 24) tz = (m[1] === "-" ? -1 : 1) * (h * 60 + mi);
      eat(m[0].length);
      continue;
    }
    eat(1);
  }
  if (stamp !== null) return { time: stamp, tz: tz ?? clock.offset(stamp) };
  if (tm.year < 0 || tm.mon < 0 || tm.day < 0 || tm.hour < 0) return null;
  if (tm.year < 1970 || tm.year >= 2100) return null;
  const local = Date.UTC(tm.year, tm.mon, tm.day, tm.hour, tm.min, tm.sec) / 1000;
  if (tz === null) {
    let off = clock.offset(local);
    off = clock.offset(local - off * 60);
    const time = local - off * 60;
    return time < 0 ? null : { time, tz: off };
  }
  const time = local - tz * 60;
  if (time < 0 || time >= TIME_MAX) return null;
  return { time, tz };
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const UNITS: [string, number][] = [["seconds", 1], ["minutes", 60], ["hours", 3600], ["days", 86400], ["weeks", 7 * 86400]];

/** Relaxed parsing: "yesterday noon", "3.weeks.ago", "last friday". `ok` is false when nothing was understood. */
export function approxidate(text: BStr, clock: Clock): { time: number; ok: boolean } {
  const exact = parseDate(text, clock);
  if (exact) return { time: exact.time, ok: true };
  const now = clock.now();
  const off = clock.offset(now);
  const wall = (t: number): Tm => {
    const d = new Date((t + clock.offset(t) * 60) * 1000);
    return { year: d.getUTCFullYear(), mon: d.getUTCMonth(), day: d.getUTCDate(), hour: d.getUTCHours(), min: d.getUTCMinutes(), sec: d.getUTCSeconds() };
  };
  const here = wall(now);
  let tm: Tm = { ...here, year: -1, mon: -1, day: -1 };
  let touched = false;
  let num = 0;
  let clockSaid = false;
  const epoch = (t: Tm): number => {
    const local = Date.UTC(t.year, t.mon, t.day, t.hour, t.min, t.sec) / 1000;
    const o = clock.offset(local - off * 60);
    return local - o * 60;
  };
  /** Fill in what was not said, move back by `sec`, and keep going from there. */
  const settle = (sec: number): number => {
    if (tm.day < 0) tm.day = here.day;
    if (tm.mon < 0) tm.mon = here.mon;
    if (tm.year < 0) {
      tm.year = here.year;
      if (tm.mon > here.mon) tm.year--;
    }
    const t = epoch(tm) - sec;
    tm = wall(t);
    return t;
  };
  const pending = (): void => {
    if (num === 0) return;
    const n = num;
    num = 0;
    if (tm.day < 0 && n < 32) tm.day = n;
    else if (tm.mon < 0 && n < 13) tm.mon = n - 1;
    else if (tm.year < 0) {
      if (n > 1969 && n < 2100) tm.year = n;
      else if (n > 69 && n < 100) tm.year = n + 1900;
      else if (n < 38) tm.year = n + 2000;
    }
  };
  const atHour = (h: number): void => {
    clockSaid = true;
    if (tm.hour < h) settle(86400);
    tm.hour = h;
    tm.min = 0;
    tm.sec = 0;
  };
  const special = (h: number): void => {
    clockSaid = true;
    if (num !== 0) {
      pending();
      tm.hour = h;
      tm.min = 0;
      tm.sec = 0;
    } else atHour(h);
  };
  const word = (w: string): void => {
    const l = w.toLowerCase();
    const mon = MONTHS.findIndex((x) => prefixOf(w, x));
    if (mon >= 0) {
      tm.mon = mon;
      touched = true;
      return;
    }
    const is = (s: string): boolean => l === s;
    if (is("now")) {
      num = 0;
      settle(0);
      touched = true;
      return;
    }
    if (is("yesterday")) {
      num = 0;
      settle(86400);
      touched = true;
      return;
    }
    if (is("today")) {
      num = 0;
      settle(0);
      if (!clockSaid) tm.hour = tm.min = tm.sec = 0;
      touched = true;
      return;
    }
    if (is("noon")) return special(12), void (touched = true);
    if (is("midnight")) return special(0), void (touched = true);
    if (is("tea")) return special(17), void (touched = true);
    if (is("never")) {
      tm = wall(0);
      num = 0;
      touched = true;
      return;
    }
    if (is("am") || is("pm")) {
      let h = tm.hour;
      if (num !== 0) {
        h = num;
        num = 0;
        tm.min = 0;
        tm.sec = 0;
      }
      tm.hour = (h % 12) + (is("pm") ? 12 : 0);
      clockSaid = true;
      touched = true;
      return;
    }
    if (num === 0) {
      const n = NUMBER_WORDS.indexOf(l);
      if (n > 0) {
        num = n;
        touched = true;
        return;
      }
      if (is("last")) {
        num = 1;
        touched = true;
      }
      return;
    }
    const singular = (u: string): boolean => prefixOf(w, u);
    for (const [u, len] of UNITS) {
      if (singular(u)) {
        settle(len * num);
        num = 0;
        touched = true;
        return;
      }
    }
    if (singular("months")) {
      settle(0);
      let n = tm.mon - num;
      num = 0;
      while (n < 0) {
        n += 12;
        tm.year--;
      }
      tm.mon = n;
      touched = true;
      return;
    }
    if (singular("years")) {
      settle(0);
      tm.year -= num;
      num = 0;
      touched = true;
      return;
    }
    const day = DAYS.findIndex((x) => prefixOf(w, x));
    if (day >= 0) {
      const t = settle(0);
      const wd = new Date((t + clock.offset(t) * 60) * 1000).getUTCDay();
      let diff = wd - day;
      let n = num - 1;
      num = 0;
      if (diff <= 0) n++;
      diff += 7 * n;
      settle(diff * 86400);
      touched = true;
    }
  };
  let s = text;
  let m: RegExpExecArray | null;
  while (s !== "") {
    if ((m = /^\d+/.exec(s))) {
      pending();
      const digits = m[0];
      const v = Number(digits);
      if ((m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?/.exec(s)) && Number(m[1]) < 25 && Number(m[2]) < 60) {
        tm.hour = Number(m[1]);
        tm.min = Number(m[2]);
        tm.sec = Number(m[3] ?? 0);
        clockSaid = true;
        s = s.slice(m[0].length);
        touched = true;
        continue;
      }
      if ((m = /^(\d+)([-/.])(\d+)\2(\d+)/.exec(s))) {
        const t: Tm = { ...tm };
        if (dateTriple(Number(m[1]), m[2]!, Number(m[3]), Number(m[4]), t, clock)) {
          tm = t;
          s = s.slice(m[0].length);
          touched = true;
          continue;
        }
      }
      if ((m = /^(\d+)([-/])(\d+)(?![\d-/])/.exec(s))) {
        const [a, b] = [Number(m[1]), Number(m[3])];
        const t: Tm = { ...tm };
        if (a > 1900 && a < 2100 && b >= 1 && b <= 12) {
          tm.year = a;
          tm.mon = b - 1;
          s = s.slice(m[0].length);
          touched = true;
          continue;
        }
        if (setDate(t, -1, a, b, clock, false) || setDate(t, -1, b, a, clock, false)) {
          tm = t;
          s = s.slice(m[0].length);
          touched = true;
          continue;
        }
      }
      if (digits.length === 8 && (m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2}):?(\d{2})?:?(\d{2})?)?/i.exec(s)) && Number(m[2]) <= 12 && Number(m[2]) > 0) {
        tm.year = Number(m[1]);
        tm.mon = Number(m[2]) - 1;
        tm.day = Number(m[3]);
        if (m[4]) {
          tm.hour = Number(m[4]);
          tm.min = Number(m[5] ?? 0);
          tm.sec = Number(m[6] ?? 0);
        }
        s = s.slice(m[0].length);
        touched = true;
        continue;
      }
      // Leading zeros as in "08" still count, but only for short numbers.
      if (digits[0] !== "0" || digits.length <= 2) num = v;
      if (digits.length <= 4) touched = true;
      s = s.slice(digits.length);
      continue;
    }
    if ((m = /^[A-Za-z]+/.exec(s))) {
      word(m[0]);
      s = s.slice(m[0].length);
      continue;
    }
    s = s.slice(1);
  }
  pending();
  return { time: settle(0), ok: touched };
}

export type DateModeType = "normal" | "human" | "relative" | "short" | "iso" | "iso-strict" | "rfc" | "strftime" | "raw" | "unix";
export interface DateMode {
  type: DateModeType;
  local: boolean;
  /** strftime pattern. */
  format?: BStr;
}
export const DATE_NORMAL: DateMode = { type: "normal", local: false };

const MODE_NAMES: Record<string, DateModeType> = {
  relative: "relative", iso8601: "iso", iso: "iso", "iso8601-strict": "iso-strict", "iso-strict": "iso-strict", rfc2822: "rfc", rfc: "rfc",
  short: "short", default: "normal", human: "human", raw: "raw", unix: "unix",
};

/** Parse a --date argument. `isTTY` decides "auto:". Null when unknown. */
export function parseDateMode(s: BStr, isTTY = false): DateMode | null {
  if (s.startsWith("auto:")) {
    if (!isTTY) return DATE_NORMAL;
    s = s.slice(5);
  }
  if (s === "local") return { type: "normal", local: true };
  let m = /^format(-local)?:([^]*)$/.exec(s);
  if (m) return { type: "strftime", local: !!m[1], format: m[2]! };
  let local = false;
  m = /^(.*)-local$/.exec(s);
  if (m) {
    local = true;
    s = m[1]!;
  }
  const type = MODE_NAMES[s];
  return type ? { type, local } : null;
}

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;

export function relativeDate(time: number, now: number): string {
  if (now < time) return "in the future";
  let diff = now - time;
  if (diff < 90) return `${plural(diff, "second")} ago`;
  diff = Math.floor((diff + 30) / 60);
  if (diff < 90) return `${plural(diff, "minute")} ago`;
  diff = Math.floor((diff + 30) / 60);
  if (diff < 36) return `${plural(diff, "hour")} ago`;
  diff = Math.floor((diff + 12) / 24);
  if (diff < 14) return `${plural(diff, "day")} ago`;
  if (diff < 70) return `${plural(Math.floor((diff + 3) / 7), "week")} ago`;
  if (diff < 365) return `${plural(Math.floor((diff + 15) / 30), "month")} ago`;
  if (diff < 1825) {
    const months = Math.floor((diff * 12 * 2 + 365) / (365 * 2));
    const y = Math.floor(months / 12);
    const mo = months % 12;
    return mo ? `${plural(y, "year")}, ${plural(mo, "month")} ago` : `${plural(y, "year")} ago`;
  }
  return `${plural(Math.floor((diff + 183) / 365), "year")} ago`;
}

function isoWeek(d: Date): [year: number, week: number] {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  const y = t.getUTCFullYear();
  return [y, Math.ceil(((t.getTime() - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7)];
}

/** strftime in the C locale. */
export function strftime(fmt: BStr, d: Date, tz: number, zoneName: string, epoch: number): BStr {
  const h12 = d.getUTCHours() % 12 || 12;
  const yday = Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000);
  const sub = (f: string): string => strftime(f, d, tz, zoneName, epoch);
  return fmt.replace(/%[EO]?([^])/g, (all, c: string) => {
    switch (c) {
      case "%": return "%";
      case "a": return DAY3[d.getUTCDay()]!;
      case "A": return DAY_FULL[d.getUTCDay()]!;
      case "b": case "h": return MON3[d.getUTCMonth()]!;
      case "B": return MONTH_FULL[d.getUTCMonth()]!;
      case "c": return sub("%a %b %e %H:%M:%S %Y");
      case "C": return pad(Math.floor(d.getUTCFullYear() / 100));
      case "d": return pad(d.getUTCDate());
      case "D": return sub("%m/%d/%y");
      case "e": return String(d.getUTCDate()).padStart(2, " ");
      case "F": return sub("%Y-%m-%d");
      case "g": return pad(isoWeek(d)[0] % 100);
      case "G": return String(isoWeek(d)[0]);
      case "H": return pad(d.getUTCHours());
      case "I": return pad(h12);
      case "j": return pad(yday + 1, 3);
      case "k": return String(d.getUTCHours()).padStart(2, " ");
      case "l": return String(h12).padStart(2, " ");
      case "m": return pad(d.getUTCMonth() + 1);
      case "M": return pad(d.getUTCMinutes());
      case "n": return "\n";
      case "p": return d.getUTCHours() < 12 ? "AM" : "PM";
      case "P": return d.getUTCHours() < 12 ? "am" : "pm";
      case "r": return sub("%I:%M:%S %p");
      case "R": return sub("%H:%M");
      case "s": return String(epoch);
      case "S": return pad(d.getUTCSeconds());
      case "t": return "\t";
      case "T": case "X": return sub("%H:%M:%S");
      case "u": return String(d.getUTCDay() || 7);
      case "U": return pad(Math.floor((yday + 7 - d.getUTCDay()) / 7));
      case "V": return pad(isoWeek(d)[1]);
      case "w": return String(d.getUTCDay());
      case "W": return pad(Math.floor((yday + 7 - ((d.getUTCDay() + 6) % 7)) / 7));
      case "x": return sub("%m/%d/%y");
      case "y": return pad(d.getUTCFullYear() % 100);
      case "Y": return String(d.getUTCFullYear());
      case "z": return formatTz(tz);
      case "Z": return zoneName;
      default: return all;
    }
  });
}

/** Largest time that still has a printable calendar date. */
const DATE_LIMIT = 8.64e12;

export function formatDate(date: GitDate, mode: DateMode, clock: Clock): BStr {
  const { time } = date;
  let { tz } = date;
  if (mode.type === "unix") return String(time);
  if (mode.local) tz = clock.offset(time);
  if (mode.type === "raw") return `${time} ${formatTz(tz)}`;
  if (mode.type === "relative") return relativeDate(time, clock.now());
  let broken = time > DATE_LIMIT;
  let d = new Date((time + tz * 60) * 1000);
  if (broken || Number.isNaN(d.getTime())) {
    broken = true;
    d = new Date(0);
    tz = 0;
  }
  const Y = d.getUTCFullYear();
  const date3 = `${Y}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const clockPart = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  switch (mode.type) {
    case "short":
      return date3;
    case "iso":
      return `${date3} ${clockPart} ${formatTz(tz)}`;
    case "iso-strict": {
      const z = formatTz(tz);
      return `${date3}T${clockPart}${tz === 0 ? "Z" : z.slice(0, 3) + ":" + z.slice(3)}`;
    }
    case "rfc":
      return `${DAY3[d.getUTCDay()]}, ${d.getUTCDate()} ${MON3[d.getUTCMonth()]} ${Y} ${clockPart} ${formatTz(tz)}`;
    case "strftime":
      return strftime(mode.format ?? "", d, tz, mode.local ? zoneNameOf(clock, tz) : "", time);
    case "human":
      return humanDate(d, time, tz, mode.local, clock);
    default:
      return `${DAY3[d.getUTCDay()]} ${MON3[d.getUTCMonth()]} ${d.getUTCDate()} ${clockPart} ${Y}` + (mode.local ? "" : ` ${formatTz(tz)}`);
  }
}

function zoneNameOf(_clock: Clock, tz: number): string {
  return tz === 0 ? "UTC" : formatTz(tz).slice(0, 3);
}

/** Leaves out whatever is obvious from today's date. */
function humanDate(d: Date, time: number, tz: number, local: boolean, clock: Clock): string {
  const now = clock.now();
  const here = clock.offset(now);
  const n = new Date((now + here * 60) * 1000);
  const hideTz = local || tz === clock.offset(time);
  const sameYear = n.getUTCFullYear() === d.getUTCFullYear();
  let hideDate = false;
  let hideWday = false;
  let hideTime = !sameYear;
  if (sameYear && n.getUTCMonth() === d.getUTCMonth()) {
    const diff = n.getUTCDate() - d.getUTCDate();
    if (diff < 0) {
      // the future: show it all
    } else if (diff === 0) {
      hideDate = true;
      hideWday = true;
    } else if (diff < 5) {
      hideDate = true;
    }
  }
  if (hideWday) return relativeDate(time, now);
  let out = "";
  if (!hideTime || !hideDate) out = hideTime ? "" : `${DAY3[d.getUTCDay()]} `;
  if (!hideDate) out += `${MON3[d.getUTCMonth()]} ${d.getUTCDate()} `;
  if (!hideTime) out += `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  else hideTime = true;
  if (!sameYear) out += String(d.getUTCFullYear());
  out = out.trimEnd();
  if (!hideTz && !hideTime) out += ` ${formatTz(tz)}`;
  return out;
}

/** Cut-off for expiry settings: "never"/"false" keep all (0), "now"/"all" drop all (Infinity). */
export function parseExpiry(s: BStr, clock: Clock): number | null {
  if (s === "never" || s === "false") return 0;
  if (s === "all" || s === "now") return Infinity;
  const r = approxidate(s, clock);
  return r.ok ? r.time : null;
}
