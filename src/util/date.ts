import type { Platform } from "../platform/types.js";
import type { BStr } from "./bytes.js";
import { fatal, type GitError } from "./errors.js";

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

/** Set a day when the numbers can be one. With `now`, only when it is not far in the future. */
function setDay(tm: Tm, year: number, mon: number, day: number, now: Moment | null): boolean {
  if (!(mon > 0 && mon < 13 && day > 0 && day < 32)) return false;
  if (!now) {
    // Without a year that makes sense, another one may follow.
    tm.mon = mon - 1;
    tm.day = day;
  }
  let full = year;
  if (year === -1) full = now ? new Date(now.time * 1000).getUTCFullYear() : -1;
  else if (year >= 1970 && year < 2100) full = year;
  else if (year > 70 && year < 100) full = year + 1900;
  else if (year >= 0 && year < 38) full = year + 2000;
  else return false;
  if (now && tm.hour >= 0 && Date.UTC(full, mon - 1, day, tm.hour, tm.min, tm.sec) / 1000 - now.offset > now.time + 10 * 86400) return false;
  if (year !== -1) tm.year = full;
  tm.mon = mon - 1;
  tm.day = day;
  return true;
}

interface Moment {
  time: number;
  tm: Tm;
  /** Seconds east of UTC. */
  offset: number;
}

function momentOf(clock: Clock): Moment {
  const time = clock.now();
  const offset = clock.offset(time) * 60;
  return { time, tm: fields(time + offset), offset };
}

/** Two or three numbers with the same sign between them: a time of day or a date. Returns how much of `s` they are, or 0. */
function joined(s: string, tm: Tm, now: Moment | null): number {
  const m = /^(\d+)([-:/.])(\d+)(?:\2(\d+))?/.exec(s);
  if (!m) return 0;
  const [a, b, c] = [Number(m[1]), Number(m[3]), m[4] === undefined ? -1 : Number(m[4])];
  const sign = m[2]!;
  if (sign === ":") {
    if (a > 24 || b > 59 || c > 60) return 0;
    tm.hour = a;
    tm.min = b;
    tm.sec = c < 0 ? 0 : c;
    // Parts of a second look like a day until there is one.
    const part = tm.year >= 0 && tm.mon >= 0 && tm.day >= 0 ? /^\.\d+/.exec(s.slice(m[0].length)) : null;
    return m[0].length + (part?.[0].length ?? 0);
  }
  if (a > 70 && (setDay(tm, a, b, c, null) || setDay(tm, a, c, b, null))) return m[0].length;
  const american = (): boolean => setDay(tm, c, a, b, now);
  const other = (): boolean => setDay(tm, c, b, a, now);
  return (sign === "." ? other() || american() : american() || other()) ? m[0].length : 0;
}

/** The hour after a "T", which digits without colons may tell. */
const EXPECTED = -2;

/** Strict parsing as used for GIT_AUTHOR_DATE and raw commit lines. Returns null when it is not a complete date. */
export function parseDate(text: BStr, clock: Clock): GitDate | null {
  let m = /^@(\d+) ([+-]\d{4})(?:\n|$)/.exec(text);
  if (m) return Number(m[1]) < 2 ** 64 - 1 ? { time: Number(m[1]), tz: parseTz(m[2]!) } : null;
  const tm: Tm = { year: -1, mon: -1, day: -1, hour: -1, min: -1, sec: -1 };
  let tz: number | null = null;
  // Seconds since 1970 say what time it is in UTC.
  let utc = false;
  const now = momentOf(clock);
  const word = (w: string): void => {
    const mon = MONTHS.findIndex((x) => prefixOf(w, x));
    if (mon >= 0) {
      tm.mon = mon;
      return;
    }
    const up = w.toUpperCase();
    const zone = Object.hasOwn(ZONES, up) ? ZONES[up] : undefined;
    if (zone) tz ??= (zone[0] + zone[1]) * 60;
    else if (up === "PM" || up === "AM") tm.hour = (tm.hour % 12) + (up === "PM" ? 12 : 0);
  };
  /** Returns how much of `s` was used. */
  const number = (s: string): number => {
    const digits = /^\d+/.exec(s)![0];
    const n = Number(digits);
    if (n >= 100000000 && Object.values(tm).every((v) => v === -1)) {
      Object.assign(tm, fields(n));
      utc = true;
      return digits.length;
    }
    const used = joined(s, tm, now);
    if (used) return used;
    if (digits.length === 8) {
      setDay(tm, Math.floor(n / 10000), Math.floor(n / 100) % 100, n % 100, null);
      return 8;
    }
    if (digits.length === 6) {
      const [h, mi, se] = [Math.floor(n / 10000), Math.floor(n / 100) % 100, n % 100];
      if (h > 24 || mi > 59 || se > 60) return 6;
      Object.assign(tm, { hour: h, min: mi, sec: se });
      return 6 + (/^\.\d+/.exec(s.slice(6))?.[0].length ?? 0);
    }
    if (tm.hour === EXPECTED) {
      const [h, mi] = digits.length === 2 ? [n, 0] : digits.length === 4 ? [Math.floor(n / 100), n % 100] : [-1, 0];
      const valid = h >= 0 && h < 25 && mi < 60;
      Object.assign(tm, valid ? { hour: h, min: mi, sec: 0 } : { hour: -1 });
      if (valid) return digits.length;
    }
    if (digits.length === 4) {
      if (n <= 1400 && tz === null) tz = Math.floor(n / 100) * 60 + (n % 100);
      else if (n > 1900 && n < 2100) tm.year = n;
    }
    if (digits.length > 2) return digits.length;
    if (n > 0 && n < 32 && tm.day < 0) tm.day = n;
    else if (digits.length === 2 && tm.year < 0 && n < 10 && tm.day >= 0) tm.year = n + 2000;
    else if (digits.length === 2 && tm.year < 0 && n >= 70) tm.year = n + 1900;
    else if (n > 0 && n < 13 && tm.mon < 0) tm.mon = n - 1;
    return digits.length;
  };
  for (let s = text; s !== "" && s[0] !== "\n"; ) {
    if (/^T\d/i.test(s) && tm.hour < 0) {
      tm.hour = EXPECTED;
      s = s.slice(1);
    } else if ((m = /^[A-Za-z]+/.exec(s))) {
      if (!/^\d/.test(s.slice(m[0].length))) word(m[0]);
      s = s.slice(m[0].length);
    } else if (/^\d/.test(s)) s = s.slice(number(s));
    else if ((m = /^([+-])(\d+)(?::(\d+))?/.exec(s))) {
      const d = m[2]!;
      let [h, mi, ok] = [Number(d.slice(0, 2)), Number(d.slice(2)), d.length === 2 || d.length === 4];
      let used = 1 + d.length;
      if (m[3] !== undefined && d.length === 2) {
        ok = m[3].length === 2;
        mi = Number(m[3]);
        used = m[0].length;
      }
      if (ok && h < 24 && mi < 60) tz = (m[1] === "-" ? -1 : 1) * (h * 60 + mi);
      s = s.slice(used);
    } else s = s.slice(1);
  }
  if (tm.year < 1970 || tm.year >= 2100 || tm.mon < 0 || tm.hour < 0 || tm.min < 0) return null;
  const local = Date.UTC(tm.year, tm.mon, tm.day, tm.hour, tm.min, Math.max(tm.sec, 0)) / 1000;
  let time = local;
  if (tz === null) {
    tz = clock.offset(utc ? local : local - clock.offset(local) * 60);
    if (!utc) time -= tz * 60;
  } else if (!utc) time -= tz * 60;
  return time < 0 || time >= TIME_MAX ? null : { time, tz };
}

/** The calendar in UTC. */
function fields(time: number): Tm {
  // Nobody asks for the day of times beyond what the calendar here knows, but the hour counts.
  const d = new Date((time > 8.64e12 ? 8629999977600 + (time % 86400) : time) * 1000);
  return { year: d.getUTCFullYear(), mon: d.getUTCMonth(), day: d.getUTCDate(), hour: d.getUTCHours(), min: d.getUTCMinutes(), sec: d.getUTCSeconds() };
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const UNITS: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86400, week: 7 * 86400 };

/** Relaxed parsing: "yesterday noon", "3.weeks.ago", "last friday". `ok` is false when nothing was understood. */
export function approxidate(text: BStr, clock: Clock): { time: number; ok: boolean } {
  const exact = parseDate(text, clock);
  if (exact) return { time: exact.time, ok: true };
  const moment = momentOf(clock);
  const here = moment.tm;
  const tm: Tm = { ...here, year: -1, mon: -1, day: -1 };
  // Of the last moment that was worked out.
  let weekday = weekdayOf(here);
  let summer = isSummer(moment.time, clock);
  let touched = false;
  let num = 0;
  let clockSaid = false;
  // "noon" in the morning is the one of yesterday, unless a day is given.
  let before = false;
  /** Fill in what was not said, move back by `sec`, and keep going from there. */
  const complete = (): void => {
    if (tm.day < 0) tm.day = here.day - (before ? 1 : 0);
    if (tm.mon < 0) tm.mon = here.mon;
    if (tm.year < 1900) tm.year = here.year - (tm.mon > here.mon ? 1 : 0);
  };
  const at = (time: number): number => {
    Object.assign(tm, fields(time + clock.offset(time) * 60));
    weekday = weekdayOf(tm);
    summer = isSummer(time, clock);
    return time;
  };
  const settle = (sec: number): number => {
    if (sec !== 0) before = false;
    complete();
    const local = Date.UTC(tm.year, tm.mon, tm.day, tm.hour, tm.min, tm.sec) / 1000;
    const guess = local - clock.offset(local - moment.offset) * 60;
    // The time is told as it was at the last moment, even when the clocks were changed since.
    const shift = summer === isSummer(guess, clock) ? 0 : summer ? -3600 : 3600;
    return at(Math.max(local - clock.offset(guess) * 60 + shift - sec, -1e11));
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
  const special = (h: number): void => {
    clockSaid = true;
    pending();
    if (tm.day < 0 && tm.hour < h) before = true;
    Object.assign(tm, { hour: h, min: 0, sec: 0 });
  };
  const half = (h: number): void => {
    clockSaid = true;
    if (num !== 0) Object.assign(tm, { hour: num, min: 0, sec: 0 });
    num = 0;
    tm.hour = (tm.hour % 12) + h;
  };
  const fixed: Record<string, () => void> = {
    now: () => {
      num = 0;
      settle(0);
    },
    yesterday: () => {
      num = 0;
      tm.day = here.day;
      settle(86400);
    },
    today: () => {
      num = 0;
      tm.day = here.day;
      complete();
      weekday = weekdayOf(here);
      if (!clockSaid) tm.hour = tm.min = tm.sec = 0;
    },
    noon: () => special(12),
    midnight: () => special(0),
    tea: () => special(17),
    never: () => {
      num = 0;
      at(0);
    },
    am: () => half(0),
    pm: () => half(12),
  };
  /** Returns whether the word means something here. */
  const word = (w: string): boolean => {
    const l = w.toLowerCase();
    const mon = MONTHS.findIndex((x) => prefixOf(w, x));
    if (mon >= 0) {
      tm.mon = mon;
      return true;
    }
    if (Object.hasOwn(fixed, l)) {
      fixed[l]!();
      return true;
    }
    if (num === 0) {
      num = l === "last" ? 1 : Math.max(NUMBER_WORDS.indexOf(l), 0);
      return num > 0;
    }
    const count = num;
    const unit = l.replace(/s$/, "");
    const day = DAYS.findIndex((x) => prefixOf(w, x));
    if (Object.hasOwn(UNITS, unit)) settle(UNITS[unit]! * count);
    else if (day >= 0) {
      const back = weekday - day;
      settle((back + 7 * (back <= 0 ? count : count - 1)) * 86400);
    } else if (unit === "month") {
      settle(0);
      const months = tm.year * 12 + tm.mon - count;
      tm.year = Math.floor(months / 12);
      tm.mon = months - tm.year * 12;
    } else if (unit === "year") {
      settle(0);
      tm.year -= count;
    } else return false;
    num = 0;
    return true;
  };
  let s = text;
  let m: RegExpExecArray | null;
  while (s !== "") {
    if ((m = /^\d+/.exec(s))) {
      pending();
      touched = true;
      const used = joined(s, tm, moment);
      if (used) {
        clockSaid ||= /^\d+:/.test(s);
        s = s.slice(used);
        continue;
      }
      const v = Number(m[0]);
      // Leading zeros as in "08" still count, but only for short numbers.
      if (m[0][0] !== "0" || m[0].length <= 2) num = v;
      if (num >= 2 ** 31) return { time: 0, ok: false };
      s = s.slice(m[0].length);
    } else if ((m = /^[A-Za-z]+/.exec(s))) {
      s = s.slice(m[0].length);
      // "5th" and "2pm" follow a number, nothing sensible is followed by one.
      if (!/^\d/.test(s) && word(m[0])) touched = true;
    } else s = s.slice(1);
  }
  pending();
  return { time: settle(0), ok: touched };
}

function weekdayOf(tm: Tm): number {
  return new Date(Date.UTC(tm.year, tm.mon, tm.day)).getUTCDay();
}

/** Whether the clocks are ahead of what they show in another part of the same year. */
function isSummer(time: number, clock: Clock): boolean {
  const year = new Date(time * 1000).getUTCFullYear();
  return clock.offset(time) > Math.min(clock.offset(Date.UTC(year, 0, 1) / 1000), clock.offset(Date.UTC(year, 6, 1) / 1000));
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

/** What to say when `parseDateMode` knows no such format. */
export function badDateFormat(v: BStr): GitError {
  return fatal(`${/^(auto:)?format/.test(v) ? "date format missing colon separator:" : "unknown date format"} ${v}`, "INVALID_ARGUMENT");
}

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

/** What one conversion of strftime gives: a number with its usual width, a text, or another pattern. */
type Conversion = BStr | { n: number; width: number; space?: true } | { pattern: string };

/** Conversions without an alternative form. All others have one, which is the same in the C locale. */
const NO_ALTERNATIVE: Record<string, string> = { E: "aAbBdDeFgGhHIjklmMSUVwW", O: "aAcDFxXY" };

/** strftime in the C locale, with the flags and widths of the GNU library: "%-d" is a day without a zero in front. */
export function strftime(fmt: BStr, d: Date, tz: number, zoneName: string, epoch: number): BStr {
  return fmt.replace(/%([-_0^#]*)(\d*)([EO]?)([^])/g, (all, flags: string, width: string, alternative: string, c: string) => {
    if (all === "%z") return formatTz(tz);
    if (all === "%Z") return zoneName;
    if (all === "%s") return String(epoch);
    const v = NO_ALTERNATIVE[alternative]?.includes(c) ? null : conversion(c, d);
    const pad = /^[^]*([-_0])/.exec(flags)?.[1];
    if (v === null) return all.padStart(Number(width), pad === "0" ? "0" : " ");
    const number = typeof v === "object" && "n" in v;
    let text = typeof v === "string" ? v : "n" in v ? String(v.n) : strftime(v.pattern, d, tz, zoneName, epoch);
    if (number && pad !== "-") text = text.padStart(v.width, pad === "_" || (v.space && pad === undefined) ? " " : "0");
    if (flags.includes("#") && /[pZ]/.test(c)) text = text.toLowerCase();
    else if ((flags.includes("^") && c !== "P") || (flags.includes("#") && /[aAbBh]/.test(c))) text = text.toUpperCase();
    return text.padStart(Number(width), pad === "0" || (number && !v.space && pad === undefined) ? "0" : " ");
  });
}

function conversion(c: string, d: Date): Conversion | null {
  const number = (n: number, width = 2): Conversion => ({ n, width });
  const spaced = (n: number): Conversion => ({ n, width: 2, space: true });
  const year = d.getUTCFullYear();
  const h = d.getUTCHours();
  const yday = Math.floor((d.getTime() - Date.UTC(year, 0, 1)) / 86400000);
  switch (c) {
    case "%": return "%";
    case "a": return DAY3[d.getUTCDay()]!;
    case "A": return DAY_FULL[d.getUTCDay()]!;
    case "b": case "h": return MON3[d.getUTCMonth()]!;
    case "B": return MONTH_FULL[d.getUTCMonth()]!;
    case "c": return { pattern: "%a %b %e %H:%M:%S %Y" };
    case "C": return number(Math.floor(year / 100));
    case "d": return number(d.getUTCDate());
    case "D": case "x": return { pattern: "%m/%d/%y" };
    case "e": return spaced(d.getUTCDate());
    case "F": return { pattern: "%Y-%m-%d" };
    case "g": return number(isoWeek(d)[0] % 100);
    case "G": return number(isoWeek(d)[0], 1);
    case "H": return number(h);
    case "I": return number(h % 12 || 12);
    case "j": return number(yday + 1, 3);
    case "k": return spaced(h);
    case "l": return spaced(h % 12 || 12);
    case "m": return number(d.getUTCMonth() + 1);
    case "M": return number(d.getUTCMinutes());
    case "n": return "\n";
    case "p": return h < 12 ? "AM" : "PM";
    case "P": return h < 12 ? "am" : "pm";
    case "r": return { pattern: "%I:%M:%S %p" };
    case "R": return { pattern: "%H:%M" };
    case "s": return { n: Math.floor(d.getTime() / 1000), width: 1, space: true };
    case "S": return number(d.getUTCSeconds());
    case "t": return "\t";
    case "T": case "X": return { pattern: "%H:%M:%S" };
    case "u": return number(d.getUTCDay() || 7, 1);
    case "U": return number(Math.floor((yday + 7 - d.getUTCDay()) / 7));
    case "V": return number(isoWeek(d)[1]);
    case "w": return number(d.getUTCDay(), 1);
    case "W": return number(Math.floor((yday + 7 - ((d.getUTCDay() + 6) % 7)) / 7));
    case "y": return number(year % 100);
    case "Y": return number(year, 1);
    // What is left of these two are the forms with flags, which do not know the zone.
    case "z": return "+0000";
    case "Z": return "GMT";
    default: return null;
  }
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
  const sameYear = n.getUTCFullYear() === d.getUTCFullYear();
  let hideDate = false;
  let hideWday = false;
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
  const day = `${MON3[d.getUTCMonth()]} ${d.getUTCDate()}`;
  if (!sameYear) return `${day} ${d.getUTCFullYear()}`;
  const at = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  const wday = DAY3[d.getUTCDay()]!;
  if (!hideDate) return `${wday} ${day} ${at}`;
  return `${wday} ${at}` + (local || tz === clock.offset(time) ? "" : ` ${formatTz(tz)}`);
}

/** Cut-off for expiry settings: "never"/"false" keep all (0), "now"/"all" drop all (Infinity). */
export function parseExpiry(s: BStr, clock: Clock): number | null {
  if (s === "never" || s === "false") return 0;
  if (s === "all" || s === "now") return Infinity;
  const r = approxidate(s, clock);
  return r.ok ? r.time : null;
}
