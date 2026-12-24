import type { Config } from "../config/config.js";
import type { Context } from "../context.js";
import { HttpError, type ByteSource, type FtpOptions, type HttpProxy, type HttpRequest, type HttpResponse, type Network } from "../platform/types.js";
import { Credential, Credentials } from "../transport/credential.js";
import { bin, fromHeader, fromText, toText, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { unlessStopped } from "../util/until.js";
import { CookieJar } from "./cookies.js";
import { challenges, Login, type Challenge, type Method } from "./login.js";
import { netrcLogin } from "./netrc.js";
import { OwnerLogin } from "./owner.js";
import { type NamedProxy, proxyFor } from "./proxy.js";
import { httpSettings, type HttpSettings } from "./settings.js";
import { HttpTrace } from "./trace.js";

const MOST_REDIRECTS = 20;
/** curl's numbers for failures, which users look for in messages. */
const REFUSED = 22;
const BAD_CERTIFICATE = 58;
export const PIN_MISMATCH = 90;
const TOO_MANY_REDIRECTS = 47;
const UNSUPPORTED = 1;

export const NO_CACHE: readonly (readonly [string, BStr])[] = [["Pragma", "no-cache"]];

export interface Ask {
  method?: string;
  url: BStr;
  /** How much of the address is about the place as a whole, which is what logins are for. */
  base?: number;
  headers?: readonly (readonly [BStr, BStr])[];
  body?: Uint8Array | (() => ByteSource);
  /** The first contact with a server, where redirections are fine by default. */
  initial?: boolean;
  /** Reading something, which may be tried again when the server is busy. */
  retry?: boolean;
  /** The answer is not to be packed on its way. */
  plain?: boolean;
}

export interface Answer {
  status: number;
  /** Where the answer comes from, after redirections. */
  url: BStr;
  header(name: string): BStr | null;
  body: ByteSource;
}

/** Why a request did not work out, for the caller to put into words. */
export class HttpFailure extends Error {
  override readonly name = "HttpFailure";
  constructor(
    message: string,
    readonly code: number,
    /** 0 when there was no answer at all. */
    readonly status = 0,
    /** What the server had to say, when it is text for users. */
    readonly said: BStr = "",
    readonly why: "login" | "missing" | "busy" | null = null,
    readonly charset: BStr = "",
  ) {
    super(message);
  }
}

interface Hop {
  r: HttpResponse;
  url: BStr;
}

export interface ClientOptions {
  remote?: { proxy: BStr | null; proxyAuthMethod: BStr | null } | null;
  /** Whether a protocol may be used for an address that the user did not give. */
  allowed?: (scheme: BStr) => boolean;
  family?: 4 | 6 | undefined;
}

/** Talks to web servers the way configuration and environment say, logging in where asked to. */
export class HttpClient {
  readonly settings: HttpSettings;
  readonly trace: HttpTrace;
  private readonly network: Network;
  private readonly credentials: Credentials;
  /** What the address, a helper or the user gave us to log in with. */
  private who: Credential;
  private readonly login: Login;
  private readonly owner: OwnerLogin;
  /** Try what works without a name, such as a Kerberos ticket. */
  private nameless: boolean;
  private readonly proxy: NamedProxy | null;
  private readonly proxyWho = new Credential();
  private readonly proxyLogin: Login;
  private readonly proxyOwner: OwnerLogin;
  private readonly jar: CookieJar | null;
  private certLogin: Credential | null = null;
  private readonly addresses = new Map<string, string[]>();

  constructor(
    private readonly ctx: Context,
    config: Config,
    url: BStr,
    readonly o: ClientOptions = {},
  ) {
    const { network } = ctx.platform;
    if (!network) throw fatal("this platform has no network", "UNSUPPORTED");
    this.network = network;
    const s = (this.settings = httpSettings(ctx, config, url, o.remote ?? null));
    this.trace = new HttpTrace(ctx);
    this.credentials = new Credentials(ctx, config);
    this.who = this.credentialOf(url);
    this.login = new Login(ctx);
    this.owner = new OwnerLogin(ctx);
    this.proxyOwner = new OwnerLogin(ctx);
    if (this.who.username !== null) this.login.use(this.who.username, this.who.password ?? "");
    this.nameless = s.emptyAuth === true;
    if (s.emptyAuth === false) this.login.without("negotiate");
    if (this.nameless) this.login.use("", "");

    this.proxy = proxyFor(ctx, url, s.proxy);
    this.proxyLogin = new Login(ctx, s.proxyAuthMethod === "anyauth" ? undefined : [s.proxyAuthMethod as Method]);
    if (this.proxy) {
      this.proxyWho.protocol = this.proxy.kind;
      this.proxyWho.host = this.proxy.written;
      this.proxyWho.username = this.proxy.user ?? null;
      this.proxyWho.password = this.proxy.password ?? null;
      this.proxy.tls = s.proxyTls;
    }
    this.jar = this.openJar();
    for (const e of s.resolve) {
      const m = /^(-)?\+?(\[[^\]]*\]|[^:]*):([0-9]+)(?::(.+))?$/.exec(e);
      if (!m || (m[1] ? m[4] : !m[4])) this.badResolve ??= e;
      else if (m[1]) this.addresses.delete(`${m[2]}:${m[3]}`);
      else this.addresses.set(`${m[2]!.toLowerCase()}:${m[3]}`, m[4]!.split(",").map((a) => a.replace(/^\[(.*)\]$/, "$1")));
    }
  }
  private badResolve: BStr | null = null;

  private credentialOf(url: BStr): Credential {
    const c = new Credential();
    if (!c.fromUrl(this.ctx, url)) throw fatal(`credential url cannot be parsed: ${url}`, "INVALID_ARGUMENT");
    return c;
  }

  private openJar(): CookieJar | null {
    const { cookieFile, saveCookies } = this.settings;
    if (cookieFile === null) return null;
    const jar = new CookieJar(() => Math.floor(this.ctx.platform.now() / 1000));
    if (cookieFile === "") {
      if (saveCookies) this.ctx.warning("ignoring http.savecookies for empty http.cookiefile");
      return jar;
    }
    try {
      jar.load(bin(this.ctx.fs.readFile(this.ctx.abs(cookieFile))));
    } catch {
      // Starts out empty.
    }
    return jar;
  }

  /** Put away what is to be kept for the next time. */
  close(): void {
    const { cookieFile, saveCookies } = this.settings;
    if (!this.jar || !cookieFile || !saveCookies) return;
    try {
      this.ctx.fs.writeFile(this.ctx.abs(cookieFile), unbin(this.jar.save()));
    } catch {
      // Nothing that a user has to hear about now.
    }
  }

  /** Send a request; what comes back is a success, everything else is thrown as an HttpFailure. */
  async ask(a: Ask): Promise<Answer> {
    if (this.badResolve !== null) throw new HttpFailure(`Couldn't parse CURLOPT_RESOLVE entry '${toText(this.badResolve)}'`, 49);
    let ask = a;
    let tries = 0;
    for (;;) {
      await this.logInEarly();
      const { r, url } = await this.follow(ask);
      const answer: Answer = {
        status: r.status,
        url,
        header: (name) => {
          const v = r.headers.get(name);
          return v === null ? null : fromHeader(v);
        },
        body: this.watched(r.body, r.status),
      };
      if (r.status >= 200 && r.status < 300) {
        this.accepted();
        return answer;
      }
      if (r.status === 401 && (await this.nextLogin(ask, r, url))) {
        r.body.close();
        // The place that we were sent to is the one that wants to know who we are.
        if (url !== ask.url) ask = { ...ask, url };
        continue;
      }
      if (r.status === 407 && (await this.nextProxyLogin(r))) {
        r.body.close();
        continue;
      }
      const why = r.status === 401 ? "login" : r.status === 404 ? "missing" : null;
      if (why === null && ask.retry && this.settings.retry.statuses.has(r.status)) {
        const wait = this.patience(r, tries);
        if (typeof wait === "number") {
          r.body.close();
          tries++;
          await this.pause(r.status, wait);
          continue;
        }
        if (wait === "enough" && r.status === 429) throw await this.failure(answer, "busy");
      }
      throw await this.failure(answer, why);
    }
  }

  private async failure(a: Answer, why: HttpFailure["why"]): Promise<HttpFailure> {
    const type = a.header("content-type") ?? "";
    const said = /^text\/plain(?:$|[ \t;])/i.test(type) ? await wholeText(a) : "";
    a.body.close();
    const charset = /;[ \t]*charset[ \t]*=[ \t]*"?([^ \t;"]+)/i.exec(type)?.[1] ?? "ISO-8859-1";
    return new HttpFailure(`The requested URL returned error: ${a.status}`, REFUSED, a.status, said, why, charset);
  }

  private accepted(): void {
    if (this.who.complete && !this.nameless && !this.owner.used) this.credentials.approve(this.settled());
    if (this.proxy && this.proxyWho.complete && !this.proxyOwner.used) this.credentials.approve(this.proxyWho);
  }

  /** Helpers are told what they said before, without what they do not know about. */
  private settled(): Credential {
    const { who } = this;
    for (const cap of [who.authCap, who.stateCap]) cap.asked &&= cap.answered;
    who.state = who.answeredState;
    return who;
  }

  private async logInEarly(): Promise<void> {
    const { proactiveAuth } = this.settings;
    if (proactiveAuth === "none" || this.nameless || this.early) return;
    this.early = true;
    if (!this.who.complete && !(await this.owner.fill(this.who, null))) {
      if (proactiveAuth === "basic") this.who.wwwAuth = ["Basic"];
      this.credentials.fill(this.who, true);
    }
    if (this.who.credential !== null) return;
    for (const m of ["negotiate", "digest", "ntlm"] as const) this.login.without(m);
    this.login.use(this.who.username, this.who.password ?? "");
  }
  private early = false;

  /** After a 401: whether there is something new to say about who we are. */
  private async nextLogin(asked: Ask, r: HttpResponse, url: BStr): Promise<boolean> {
    const { who, login } = this;
    const offers = values(r, "www-authenticate").map(unfold);
    const offered = challenges(offers);
    who.wwwAuth = offers;
    if (who.multistage && who.credential !== null) {
      who.nextRound();
      who.wwwAuth = offers;
      this.credentials.fill(who, true);
      return true;
    }
    if (this.owner.used) {
      if (!(await this.owner.fill(who, realmOf(offered)))) return false;
      login.use(who.username, who.password ?? "");
      return true;
    }
    if (who.complete && !this.nameless) {
      this.credentials.reject(this.settled());
      return false;
    }
    const kerberos = offered.some((c) => c.scheme === "negotiate");
    if (this.settings.emptyAuth === "auto" && kerberos && !this.nameless && !this.triedNameless) {
      this.nameless = this.triedNameless = true;
      login.use("", "");
      return true;
    }
    login.narrow(offered);
    login.without("negotiate");
    this.nameless = false;
    if (url !== asked.url) {
      const rest = asked.url.slice(asked.base ?? asked.url.length);
      this.who = this.credentialOf(url.endsWith(rest) ? url.slice(0, url.length - rest.length) : url);
    }
    if (!(await this.owner.fill(this.who, realmOf(offered)))) this.credentials.fill(this.who, !asked.body);
    login.use(this.who.credential === null ? this.who.username : null, this.who.password ?? "");
    return true;
  }
  private triedNameless = false;

  private async nextProxyLogin(r: HttpResponse): Promise<boolean> {
    const { proxyWho, proxyOwner } = this;
    const again = proxyOwner.used;
    if ((again || !proxyWho.complete) && (await proxyOwner.fill(proxyWho, realmOf(challenges(values(r, "proxy-authenticate")))))) {
      this.proxyLogin.use(proxyWho.username, proxyWho.password ?? "");
      return true;
    }
    if (again) return false;
    if (proxyWho.complete) {
      this.credentials.reject(proxyWho);
      return false;
    }
    if (proxyWho.username === null) return false;
    this.credentials.fill(proxyWho);
    return true;
  }

  /** Seconds to wait before asking a busy server again, unless that takes too long or was done often enough. */
  private patience(r: HttpResponse, tries: number): number | "too long" | "enough" | null {
    const { after, longest, max } = this.settings.retry;
    const note = (key: string, value: string | number): void => this.ctx.trace.data("http", `http/429-${key}`, value, false);
    const wish = retryAfter(r.headers.get("retry-after"), this.ctx.platform.now());
    note("retry-after", wish ?? -1);
    if (max <= 0) return null;
    if (tries >= max) {
      note("error", "retries-exhausted");
      return "enough";
    }
    if (wish !== null) {
      if (wish <= longest) return wish;
      this.ctx.error(`response requested a delay greater than http.maxRetryTime (${wish} > ${longest} seconds)`);
      note("error", "exceeds-max-retry-time");
      note("requested-delay", wish);
      return "too long";
    }
    if (after > longest) {
      this.ctx.error(`http.retryAfter exceeds http.maxRetryTime (${after} > ${longest} seconds)`);
      note("error", "config-exceeds-max-retry-time");
      return "too long";
    }
    note("retry-source", "config-default");
    return Math.min(after * 2 ** tries, longest);
  }

  private async pause(status: number, seconds: number): Promise<void> {
    if (seconds <= 0) return;
    this.ctx.warning(`${status === 429 ? "rate limited" : `HTTP ${status}`}, waiting ${seconds} seconds before retry`);
    this.ctx.trace.data("http", "http/retry-sleep-seconds", seconds, false);
    await unlessStopped(this.ctx.platform.stop, new Promise((resolve) => setTimeout(resolve, seconds * 1000)));
  }

  /** One request with what follows from it by itself: redirections and the steps of a login. */
  private async follow(a: Ask): Promise<Hop> {
    const { followRedirects } = this.settings;
    const mayMove = followRedirects === true || (followRedirects === "initial" && !!a.initial);
    this.fromNetrc(a.url);
    let { url } = a;
    let place = placeOf(url);
    const { host } = place;
    for (let hops = 0; ; ) {
      const r = await this.exchange(a, place, place.host === host, mayMove);
      if (r.url !== toText(place.url)) return { r, url: fromText(r.url) };
      const to = r.headers.get("location");
      if (!mayMove || to === null || r.status < 300 || r.status > 399 || r.status === 304 || r.status === 305) return { r, url };
      if (hops++ >= MOST_REDIRECTS) throw new HttpFailure(`Maximum (${MOST_REDIRECTS}) redirects followed`, TOO_MANY_REDIRECTS, r.status);
      const next = fromText(new URL(toText(fromHeader(to)), toText(place.url)).href);
      r.body.close();
      const scheme = next.slice(0, next.indexOf(":"));
      if (!(scheme === "http" || scheme === "https") || this.o.allowed?.(scheme) === false) throw new HttpFailure(`Protocol "${scheme}" not supported or disabled in libcurl`, UNSUPPORTED);
      this.trace.info(`Issue another request to this URL: '${next}'`);
      url = next;
      place = placeOf(url);
    }
  }

  private fromNetrc(url: BStr): void {
    if (this.readNetrc || this.nameless || this.who.password !== null || this.who.credential !== null || this.early) return;
    this.readNetrc = true;
    const home = this.ctx.env["HOME"];
    if (home === undefined || !this.who.host) return;
    let text: BStr;
    try {
      text = bin(this.ctx.fs.readFile(`${home}/.netrc`));
    } catch {
      return;
    }
    const host = this.credentialOf(url).host!.replace(/:[0-9]*$/, "");
    const found = netrcLogin(text, host, this.who.username);
    if (found) this.login.use(this.who.username ?? found.login ?? "", found.password);
  }
  private readNetrc = false;

  private async exchange(a: Ask, to: Place, home: boolean, mayMove: boolean): Promise<HttpResponse> {
    const method = a.method ?? (a.body ? "POST" : "GET");
    for (;;) {
      const { target } = to;
      const auth = home && this.who.credential === null ? this.login.header(method, target) : null;
      const proxyAuth = this.proxyHeader(method, target);
      const r = await this.send(a, method, to, auth, proxyAuth, mayMove, home);
      if (r.status === 401 && home && this.who.credential === null && this.login.refused(challenges(values(r, "www-authenticate")), auth)) {
        this.trace.info("Ignoring the response-body");
        r.body.close();
        continue;
      }
      if (r.status === 407 && this.proxyLogin.refused(challenges(values(r, "proxy-authenticate")), proxyAuth)) {
        r.body.close();
        continue;
      }
      return r;
    }
  }

  private proxyHeader(method: string, target: BStr): BStr | null {
    const { proxy, proxyWho } = this;
    if (!proxy || proxy.kind.startsWith("socks") || proxyWho.username === null) return null;
    // A proxy with a name but no password is asked for one before anything is sent.
    if (proxyWho.password === null) {
      if (this.ctx.onCredential) return null;
      this.credentials.fill(proxyWho);
    }
    if (!this.proxyLogin.active) this.proxyLogin.use(proxyWho.username, proxyWho.password ?? "");
    return this.proxyLogin.header(method, target);
  }

  private async send(a: Ask, method: string, to: Place, auth: BStr | null, proxyAuth: BStr | null, mayMove: boolean, home: boolean): Promise<HttpResponse> {
    const { settings: s, proxy } = this;
    const { host, secure, name, port, target, url, ftp } = to;
    let headers: [BStr, BStr][] = [["Host", host]];
    const throughProxy = proxy && !proxy.kind.startsWith("socks");
    if (throughProxy && !secure && proxyAuth !== null) headers.push(["Proxy-Authorization", proxyAuth]);
    if (auth !== null) headers.push(["Authorization", auth]);
    headers.push(["User-Agent", s.userAgent]);
    if (!a.headers?.some(([k]) => k === "Accept")) headers.push(["Accept", "*/*"]);
    if (!a.plain) headers.push(["Accept-Encoding", "deflate, gzip, br, zstd"]);
    if (typeof a.body === "function") headers.push(["Transfer-Encoding", "chunked"]);
    const cookies = this.jar?.headerFor(url);
    if (cookies) headers.push(["Cookie", cookies]);
    const extra = s.extraHeaders.flatMap(extraHeader);
    const replaced = new Set(s.extraHeaders.map((h) => h.replace(/[:;][^]*/, "").toLowerCase()));
    headers = headers.filter(([k]) => !replaced.has(k.toLowerCase()));
    const own = (a.headers ?? []) as [BStr, BStr][];
    const kind = a.body ? 2 : 0;
    const { authType, credential } = this.who;
    const ticket: [BStr, BStr][] = home && authType !== null && credential !== null ? [["Authorization", `${authType} ${credential}`]] : [];
    headers.push(...extra, ...own.slice(0, kind), ...(kind ? ticket : []));
    if (s.acceptLanguage !== null) headers.push(["Accept-Language", s.acceptLanguage]);
    headers.push(...own.slice(kind), ...(kind ? [] : ticket));
    if (a.body instanceof Uint8Array) headers.push(["Content-Length", String(a.body.length)]);
    let shown = ftp;
    const show = (version: string): void => {
      if (shown) return;
      shown = true;
      this.trace.request(version, method, throughProxy && !secure ? url : target, headers);
      if (a.body instanceof Uint8Array) this.trace.sent(a.body);
    };
    const req: HttpRequest = {
      method,
      url: toText(url),
      headers: headers.map(([k, v]) => [k, v]),
      followRedirects: mayMove,
      tls: this.withPassword(),
      proxy: proxy && this.proxyWith(proxyAuth),
      ...(s.lowSpeed.limit > 0 && s.lowSpeed.time > 0 ? { lowSpeed: s.lowSpeed } : {}),
      ...(s.keepAliveIdle !== null && s.keepAliveIdle >= 0 ? { keepAliveIdle: s.keepAliveIdle } : {}),
      ...(ftp ? { ftp: { ...s.ftp, ...this.ftpLogin() } } : {}),
      ...(this.o.family ? { family: this.o.family } : {}),
      ...(s.oldVersion ? { oldVersion: true } : {}),
      ...(this.trace.on ? { onSend: show, onInfo: (text: string) => this.trace.info(fromText(text)) } : {}),
    };
    const known = this.addresses.get(`${name}:${port}`);
    if (known) req.addresses = known;
    if (a.body instanceof Uint8Array) req.body = a.body;
    else if (a.body) req.body = this.shown(a.body());
    let r: HttpResponse;
    try {
      r = await this.network.http(req);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      if (e.answer?.status === 407 && throughProxy) {
        const fake: HttpResponse = { status: 407, statusText: "", url: req.url, headers: new Headers(), rawHeaders: e.answer.rawHeaders, body: { read: () => Promise.resolve(null), close() {} } };
        if (this.proxyLogin.refused(challenges(values(fake, "proxy-authenticate")), proxyAuth)) return this.send(a, method, to, auth, this.proxyHeader("CONNECT", host), mayMove, home);
      }
      if (e.code === BAD_CERTIFICATE && this.certLogin) {
        this.credentials.reject(this.certLogin);
        throw new HttpFailure(fromText(e.message), e.code, 0, "", "login");
      }
      throw new HttpFailure(fromText(e.message), e.code, e.answer?.status);
    }
    if (this.trace.on) show(r.version ?? "1.1");
    this.trace.response(r);
    for (const c of values(r, "set-cookie")) this.jar?.set(c, url);
    return r;
  }

  private proxyWith(authorization: BStr | null): HttpProxy {
    const p = { ...this.proxy! };
    if (authorization !== null) p.authorization = authorization;
    return p;
  }

  private ftpLogin(): FtpOptions {
    const { username, password } = this.who;
    return username === null ? {} : { username, ...(password === null ? {} : { password }) };
  }

  /** The key of our certificate may be locked. */
  private withPassword(): HttpSettings["tls"] {
    const { tls, certPassword } = this.settings;
    if (!certPassword || tls.cert === undefined || tls.passphrase !== undefined) return tls;
    const c = (this.certLogin = new Credential());
    c.protocol = "cert";
    c.host = c.username = "";
    c.path = tls.cert;
    this.credentials.fill(c);
    tls.passphrase = c.password!;
    return tls;
  }

  private watched(body: ByteSource, status: number): ByteSource {
    return {
      read: async () => {
        try {
          const c = await body.read();
          if (c) this.trace.received(c);
          return c;
        } catch (e) {
          throw e instanceof HttpError ? new HttpFailure(fromText(e.message), e.code, status) : e;
        }
      },
      close: () => body.close(),
    };
  }
  private shown(body: ByteSource): ByteSource {
    return {
      read: async () => {
        const c = await body.read();
        if (c) this.trace.sent(c);
        return c;
      },
      close: () => body.close(),
    };
  }
}

/** Header values are bytes, whatever the platform makes of them. */

/** Lines that were folded leave more space behind than there should be. */
const unfold = (v: BStr): BStr => v.replace(/("(?:[^"\\]|\\[^])*")|[ \t]+/g, (_, quoted: BStr | undefined) => quoted ?? " ");

/** All values of a header, each on its own where the platform tells. */
const realmOf = (offered: readonly Challenge[]): BStr | null => offered.find((c) => c.params.has("realm"))?.params.get("realm") ?? null;

function values(r: HttpResponse, name: string): BStr[] {
  if (r.rawHeaders) return r.rawHeaders.filter(([k]) => k.toLowerCase() === name).map(([, v]) => fromHeader(v));
  const v = r.headers.get(name);
  return v === null ? [] : [fromHeader(v)];
}

function extraHeader(line: BStr): [BStr, BStr][] {
  const m = /^([^:]+):[ \t]*(.*)$/s.exec(line);
  if (m) return m[2] === "" ? [] : [[m[1]!, m[2]!]];
  return line.endsWith(";") ? [[line.slice(0, -1), ""]] : [];
}

function retryAfter(v: string | null, now: number): number | null {
  if (v === null) return null;
  if (/^[0-9]+$/.test(v)) return Number(v);
  const at = Date.parse(v);
  return Number.isFinite(at) && /[A-Za-z]{3}/.test(v) ? Math.max(0, Math.ceil((at - now) / 1000)) : null;
}

const USUAL_PORTS = new Map([["http", 80], ["https", 443], ["ftp", 21], ["ftps", 990]]);

interface Place {
  /** Without a login, and with nothing left to tidy up. */
  url: BStr;
  /** With its port, unless that is the usual one. */
  host: BStr;
  name: BStr;
  port: number;
  /** Path and query. */
  target: BStr;
  secure: boolean;
  ftp: boolean;
}

/** Take a URL apart, or fail in the words of curl. */
function placeOf(url: BStr): Place {
  const rejected = (why: string): Error => new HttpFailure(`URL rejected: ${why}`, 3);
  const m = /^([a-z][a-z0-9+.-]*):\/{1,3}(?:[^/?#@]*@)?(\[[^\]/?#]*\]|[^/:?#]*)(?::([^/?#]*))?([^#]*)/is.exec(url);
  if (!m) throw rejected("Malformed input to a URL function");
  const scheme = m[1]!.toLowerCase();
  const usual = USUAL_PORTS.get(scheme);
  if (usual === undefined) throw new HttpFailure(`Protocol "${scheme}" not supported or disabled in libcurl`, UNSUPPORTED);
  const name = m[2]!.toLowerCase();
  if (name === "") throw rejected("No host part in the URL");
  if (/[\x00-\x20\x7f<>"\\^`{|}%]/.test(name)) throw rejected("Malformed input to a URL function");
  const port = m[3] ? Number(m[3]) : usual;
  if (m[3] && !(/^[0-9]+$/.test(m[3]) && port <= 65535)) throw rejected("Port number was not a decimal number between 0 and 65535");
  const host = port === usual ? name : `${name}:${port}`;
  const [, path = "", query = ""] = /^([^?]*)([^]*)$/.exec(m[4]!)!;
  const target = tidyPath(path) + query;
  return { url: `${scheme}://${host}${target}`, host, name, port, target, secure: scheme === "https", ftp: scheme.startsWith("ftp") };
}

/** Work out "." and ".." in a path. */
function tidyPath(path: BStr): BStr {
  if (path === "") return "/";
  if (!/\/\.\.?(?:\/|$)/.test(path)) return path;
  const out: BStr[] = [];
  const parts = path.slice(1).split("/");
  parts.forEach((p, i) => {
    if (p === "..") out.pop();
    else if (p !== ".") out.push(p);
    if (i === parts.length - 1 && (p === "." || p === "..")) out.push("");
  });
  return `/${out.join("/")}`;
}

async function wholeText(a: Answer): Promise<BStr> {
  let out = "";
  try {
    for (let c = await a.body.read(); c !== null; c = await a.body.read()) out += bin(c);
  } catch {
    // What arrived is better than nothing.
  }
  return out;
}

