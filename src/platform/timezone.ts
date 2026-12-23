/** UTC offsets for the TZ forms git users set: IANA names and POSIX rules such as "EST5EDT". */

const cache = new Map<string, Intl.DateTimeFormat | null>();

function ianaOffset(epochSec: number, tz: string): number | null {
  let f = cache.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      f = null;
    }
    cache.set(tz, f);
  }
  if (!f) return null;
  const v: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(epochSec * 1000))) v[p.type] = Number(p.value);
  const local = Date.UTC(v["year"]!, v["month"]! - 1, v["day"]!, v["hour"]!, v["minute"]!, v["second"]!) / 1000;
  return Math.round((local - epochSec) / 60);
}

function parseOffset(s: string): number {
  const m = /^([+-]?)(\d{1,3})(?::(\d{2}))?(?::\d{2})?$/.exec(s);
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3] ?? 0);
  // POSIX counts hours west of Greenwich.
  return m[1] === "-" ? v : -v;
}

function ruleTime(rule: string, year: number, offset: number): number {
  const [day, time = "2"] = rule.split("/");
  const t = /^(-?\d+)(?::(\d+))?/.exec(time)!;
  const secs = Number(t[1]) * 3600 + Number(t[2] ?? 0) * 60;
  let base: number;
  const m = /^M(\d+)\.(\d)\.(\d)$/.exec(day!);
  if (m) {
    const month = Number(m[1]) - 1;
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    let d = 1 + ((Number(m[3]) - first + 7) % 7) + (Number(m[2]) - 1) * 7;
    const len = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    if (d > len) d -= 7;
    base = Date.UTC(year, month, d) / 1000;
  } else if (day!.startsWith("J")) {
    const n = Number(day!.slice(1));
    const leap = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
    base = Date.UTC(year, 0, n + (leap && n >= 60 ? 1 : 0)) / 1000;
  } else {
    base = Date.UTC(year, 0, Number(day) + 1) / 1000;
  }
  return base + secs - offset * 60;
}

/** Zones with a history of their own, though they look like a rule. */
const NAMED = new Set(["EST5EDT", "CST6CDT", "MST7MDT", "PST8PDT"]);

export function offsetFor(epochSec: number, tz: string | undefined, systemOffset: (epochSec: number) => number): number {
  if (tz === undefined) return systemOffset(epochSec);
  if (tz === "" || tz === "UTC" || tz === "GMT" || tz === "UTC0") return 0;
  if (tz.startsWith(":")) tz = tz.slice(1);
  const m = NAMED.has(tz) ? null : /^(<[^>]+>|[A-Za-z]{3,})([+-]?\d{1,3}(?::\d{2}){0,2})(?:(<[^>]+>|[A-Za-z]{3,})([+-]?\d{1,3}(?::\d{2}){0,2})?(?:,([^,]+),([^,]+))?)?$/.exec(tz);
  if (m) {
    const std = parseOffset(m[2]!);
    if (!m[3]) return std;
    const dst = m[4] ? parseOffset(m[4]) : std + 60;
    const year = new Date((epochSec + std * 60) * 1000).getUTCFullYear();
    const start = ruleTime(m[5] ?? "M3.2.0", year, std);
    const end = ruleTime(m[6] ?? "M11.1.0", year, dst);
    const inDst = start < end ? epochSec >= start && epochSec < end : epochSec >= start || epochSec < end;
    return inDst ? dst : std;
  }
  return ianaOffset(epochSec, tz) ?? 0;
}
