import type { Config } from "../config/config.js";
import { configFor } from "../config/urlmatch.js";
import type { Context } from "../context.js";
import type { FtpOptions, TlsOptions } from "../platform/types.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { userAgent } from "../transport/agent.js";

/** Everything that configuration and environment say about talking to one address. */
export interface HttpSettings {
  userAgent: BStr;
  acceptLanguage: BStr | null;
  extraHeaders: BStr[];
  cookieFile: BStr | null;
  saveCookies: boolean;
  /** Bodies above this many bytes are sent in pieces while they are made. */
  postBuffer: number;
  followRedirects: "initial" | boolean;
  /** Log in without a name: only when the server offers a method that needs it, always, or never. */
  emptyAuth: "auto" | boolean;
  /** Log in before the server asks for it. */
  proactiveAuth: "none" | "auto" | "basic";
  lowSpeed: { limit: number; time: number };
  keepAliveIdle: number | null;
  maxRequests: number;
  tls: TlsOptions;
  /** The file with our key needs a password, which we ask for. */
  certPassword: boolean;
  ftp: FtpOptions;
  /** Never use HTTP/2. */
  oldVersion: boolean;
  proxy: BStr | null;
  proxyAuthMethod: BStr;
  proxyTls: TlsOptions;
  proxyCertPassword: boolean;
  /** Entries such as "example.com:443:127.0.0.1". */
  resolve: BStr[];
  retry: RetrySettings;
}

export interface RetrySettings {
  max: number;
  /** Seconds before the first new attempt. */
  after: number;
  /** Longest time that one attempt may be put off. */
  longest: number;
  statuses: ReadonlySet<number>;
}

const TLS_VERSIONS: Record<string, TlsOptions["minVersion"] | null> = { sslv2: null, sslv3: null, tlsv1: "TLSv1", "tlsv1.0": "TLSv1", "tlsv1.1": "TLSv1.1", "tlsv1.2": "TLSv1.2", "tlsv1.3": "TLSv1.3" };
const PROXY_METHODS = ["basic", "digest", "negotiate", "ntlm", "anyauth"];
const DEFAULT_POST_BUFFER = 1 << 20;
const SMALLEST_POST_BUFFER = 65520;

export function httpSettings(ctx: Context, whole: Config, url: BStr, remote: { proxy: BStr | null; proxyAuthMethod: BStr | null } | null = null): HttpSettings {
  const c = configFor(whole, "http", url);
  c.base = whole.base;
  const { env } = ctx;
  const path = (key: string, variable: string): BStr | undefined => env[variable] ?? c.path(`http.${key}`, ctx) ?? undefined;
  const word = (key: string, variable: string): BStr | null => env[variable] ?? c.get(`http.${key}`);
  const number = (key: string, variable: string, fallback: number): number => {
    const set = c.int(`http.${key}`, fallback);
    const e = env[variable];
    if (e === undefined) return set;
    if (/^[ \t]*[-+]?[0-9]+$/.test(e)) return Number(e);
    ctx.warning(`failed to parse ${variable}`);
    return set;
  };
  /** Words of the environment that make no number count as nothing. */
  const loose = (key: string, variable: string): number | null => {
    const set = c.int(`http.${key}`);
    const e = env[variable];
    return e === undefined ? set : parseInt(e, 10) || 0;
  };

  let postBuffer = c.int("http.postbuffer", DEFAULT_POST_BUFFER);
  if (postBuffer < 0) {
    ctx.warning(`negative value for http.postBuffer; defaulting to ${SMALLEST_POST_BUFFER}`);
    postBuffer = SMALLEST_POST_BUFFER;
  }
  const backend = c.get("http.sslbackend");
  if (backend !== null && backend !== "openssl") throw fatal(`Unsupported SSL backend '${backend}'. Supported SSL backends:\n\topenssl`, "UNSUPPORTED");
  for (const key of ["schannelcheckrevoke", "schannelusesslcainfo"]) c.bool(`http.${key}`);
  const delegation = c.get("http.delegation");
  if (delegation !== null && !/^(?:none|policy|always)$/i.test(delegation)) ctx.warning(`Unknown delegation method '${delegation}': using default`);
  const version = c.get("http.version");
  if (version !== null && version !== "HTTP/2" && version !== "HTTP/1.1") ctx.warning(`unknown value given to http.version: '${version}'`);
  const ftp: FtpOptions = { epsv: !c.bool("http.noepsv", env["GIT_CURL_FTP_NO_EPSV"] !== undefined), secureIfOffered: c.bool("http.ssltry", false) };
  const tls: TlsOptions = { verify: c.bool("http.sslverify", true) && env["GIT_SSL_NO_VERIFY"] === undefined };
  const optional = (o: TlsOptions, name: "caFile" | "caDir" | "cert" | "key" | "pinnedKey" | "ciphers", v: BStr | null | undefined): void => {
    if (v !== null && v !== undefined && v !== "") o[name] = v;
  };
  optional(tls, "caFile", path("sslcainfo", "GIT_SSL_CAINFO"));
  optional(tls, "caDir", path("sslcapath", "GIT_SSL_CAPATH"));
  optional(tls, "cert", path("sslcert", "GIT_SSL_CERT"));
  optional(tls, "key", path("sslkey", "GIT_SSL_KEY"));
  optional(tls, "pinnedKey", c.path("http.pinnedpubkey", ctx));
  optional(tls, "ciphers", word("sslcipherlist", "GIT_SSL_CIPHER_LIST"));
  const certType = word("sslcerttype", "GIT_SSL_CERT_TYPE")?.toUpperCase();
  if (certType === "PEM" || certType === "DER" || certType === "P12") tls.certType = certType;
  const tlsVersion = word("sslversion", "GIT_SSL_VERSION");
  if (tlsVersion !== null && tlsVersion !== "") {
    const v = Object.hasOwn(TLS_VERSIONS, tlsVersion) ? TLS_VERSIONS[tlsVersion] : undefined;
    if (v === undefined) ctx.warning(`unsupported ssl version ${tlsVersion}: using default`);
    else if (v !== null) tls.minVersion = v;
  }

  const proxyTls: TlsOptions = {};
  optional(proxyTls, "caFile", path("proxysslcainfo", "GIT_PROXY_SSL_CAINFO"));
  optional(proxyTls, "cert", path("proxysslcert", "GIT_PROXY_SSL_CERT"));
  optional(proxyTls, "key", path("proxysslkey", "GIT_PROXY_SSL_KEY"));
  let proxyAuthMethod = env["GIT_HTTP_PROXY_AUTHMETHOD"] ?? remote?.proxyAuthMethod ?? c.get("http.proxyauthmethod") ?? "anyauth";
  if (!PROXY_METHODS.includes(proxyAuthMethod)) {
    ctx.warning(`unsupported proxy authentication method ${proxyAuthMethod}: using anyauth`);
    proxyAuthMethod = "anyauth";
  }

  return {
    ftp,
    oldVersion: version === "HTTP/1.1",
    userAgent: word("useragent", "GIT_HTTP_USER_AGENT") ?? userAgent(ctx),
    acceptLanguage: acceptLanguage(ctx),
    extraHeaders: c.list("http.extraheader", true),
    cookieFile: c.path("http.cookiefile", ctx),
    saveCookies: c.bool("http.savecookies", false),
    postBuffer,
    followRedirects: c.get("http.followredirects") === "initial" ? "initial" : (c.bool("http.followredirects") ?? "initial"),
    emptyAuth: c.get("http.emptyauth") === "auto" ? "auto" : (c.bool("http.emptyauth") ?? "auto"),
    proactiveAuth: proactive(ctx, c),
    lowSpeed: { limit: number("lowspeedlimit", "GIT_HTTP_LOW_SPEED_LIMIT", -1), time: number("lowspeedtime", "GIT_HTTP_LOW_SPEED_TIME", -1) },
    keepAliveIdle: loose("keepaliveidle", "GIT_HTTP_KEEPALIVE_IDLE"),
    maxRequests: Math.max(1, loose("maxrequests", "GIT_HTTP_MAX_REQUESTS") ?? 5),
    tls,
    certPassword: c.bool("http.sslcertpasswordprotected", false) || (tls.cert !== undefined && ctx.envBool("GIT_SSL_CERT_PASSWORD_PROTECTED", false)),
    proxy: remote?.proxy ?? c.get("http.proxy"),
    proxyAuthMethod,
    proxyTls,
    proxyCertPassword: c.bool("http.proxysslcertpasswordprotected", false) || (proxyTls.cert !== undefined && ctx.envBool("GIT_PROXY_SSL_CERT_PASSWORD_PROTECTED", false)),
    resolve: c.list("http.curloptresolve", true),
    retry: {
      max: number("maxretries", "GIT_HTTP_MAX_RETRIES", 0),
      after: number("retryafter", "GIT_HTTP_RETRY_AFTER", 10),
      longest: number("maxretrytime", "GIT_HTTP_MAX_RETRY_TIME", 300),
      statuses: statuses(word("retrystatuscodes", "GIT_HTTP_RETRY_STATUS_CODES")),
    },
  };
}

function proactive(ctx: Context, c: Config): HttpSettings["proactiveAuth"] {
  const v = c.get("http.proactiveauth");
  if (v === null || v === "none") return "none";
  if (v === "auto" || v === "basic") return v;
  ctx.warning("Unknown value for http.proactiveauth");
  return "none";
}

function statuses(list: BStr | null): Set<number> {
  if (list === null) return new Set([429]);
  const codes = list.split(/[, \t\n]+/).filter((w) => /^[0-9]+$/.test(w)).map(Number);
  // Answers that ask for a login or say that nothing is there have a meaning of their own.
  return new Set(codes.filter((n) => n >= 400 && n <= 599 && n !== 401 && n !== 404));
}

const MOST_LANGUAGES = 1000;
const LONGEST_HEADER = 4000;

/** The languages that the user prefers, as "ko-KR, en;q=0.9, *;q=0.8". */
function acceptLanguage(ctx: Context): BStr | null {
  const { env } = ctx;
  let list = env["LANGUAGE"] ?? "";
  if (list === "") {
    const locale = env["LC_ALL"] || env["LC_MESSAGES"] || env["LANG"] || "";
    if (/^(?:|C|C\..*|POSIX)$/.test(locale)) return null;
    list = locale;
  }
  const tags = list
    .split(":")
    .map((l) => /^[A-Za-z0-9_]*/.exec(l)![0].replace(/_/g, "-"))
    .filter((l) => l !== "")
    .slice(0, MOST_LANGUAGES - 1);
  if (!tags.length) return null;
  tags.push("*");
  const digits = tags.length <= 10 ? 1 : tags.length <= 100 ? 2 : 3;
  const steps = 10 ** digits;
  let out = "";
  for (const [i, tag] of tags.entries()) {
    const q = Math.max(steps - i, 1);
    const next = `${i ? ", " : ""}${tag}${i ? `;q=0.${String(q).padStart(digits, "0")}` : ""}`;
    if (`Accept-Language: ${out}${next}`.length >= LONGEST_HEADER) break;
    out += next;
  }
  return out;
}
