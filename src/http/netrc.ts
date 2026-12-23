import type { BStr } from "../util/bytes.js";

/** Words of the file, where a quoted word may hold spaces and a comment ends with its line. */
function words(text: BStr): BStr[] {
  const out: BStr[] = [];
  for (const m of text.matchAll(/#[^\n]*|"((?:[^"\\\n]|\\.)*)"?|[^ \t\r\n]+/g)) {
    if (m[1] !== undefined) out.push(m[1].replace(/\\(.)/g, (_, c: string) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c));
    else if (!m[0].startsWith("#")) out.push(m[0]);
  }
  return out;
}

/** The login that a .netrc file holds for a host, of a certain user where one is known. */
export function netrcLogin(text: BStr, host: BStr, user: BStr | null): { login: BStr | null; password: BStr } | null {
  const w = words(text);
  let entry: { login: BStr | null; password: BStr | null } | null = null;
  const good = (): boolean => entry !== null && entry.password !== null && (user === null || entry.login === null || entry.login === user);
  for (let i = 0; i < w.length; i++) {
    const word = w[i]!;
    if (word === "machine" || word === "default") {
      if (good()) break;
      const here = word === "default" || w[++i]?.toLowerCase() === host.toLowerCase();
      entry = here ? { login: null, password: null } : null;
    } else if (word === "macdef") {
      while (i + 1 < w.length && w[i + 1] !== "machine" && w[i + 1] !== "default") i++;
    } else if (word === "login" || word === "password" || word === "account") {
      const value = w[++i];
      if (entry && value !== undefined && word !== "account") entry[word] = value;
    }
  }
  return good() ? { login: entry!.login, password: entry!.password! } : null;
}
