import type { Config } from "../config/config.js";
import { parseBool } from "../config/config.js";
import { matchUrl, normalizeUrl } from "../config/urlmatch.js";
import type { Context } from "../context.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal, GitError, strerror } from "../util/errors.js";
import { isAbs } from "../util/paths.js";
import { urlDecode } from "./url.js";

interface Capability {
  /** The program asking us can handle it. */
  asked: boolean;
  /** The helper that answered can. */
  answered: boolean;
}

/** A description of who logs in where, as passed between git and its helpers. */
export class Credential {
  protocol: BStr | null = null;
  host: BStr | null = null;
  path: BStr | null = null;
  username: BStr | null = null;
  password: BStr | null = null;
  /** Ready-made secret for the scheme in `authType`, used instead of name and password. */
  credential: BStr | null = null;
  authType: BStr | null = null;
  ephemeral = false;
  /** The helper wants another round before the login is complete. */
  multistage = false;
  refreshToken: BStr | null = null;
  /** Seconds since the epoch; null for never. */
  expiry: number | null = null;
  wwwAuth: BStr[] = [];
  /** Opaque words of helpers: what we pass on, and what came back. */
  state: BStr[] = [];
  answeredState: BStr[] = [];
  quit = false;
  readonly authCap: Capability = { asked: false, answered: false };
  readonly stateCap: Capability = { asked: false, answered: false };
  approved = false;

  get complete(): boolean {
    return (this.username !== null && this.password !== null) || this.credential !== null;
  }

  /** Take over what a URL says; false (after a warning) when it holds a newline or no scheme. */
  fromUrl(ctx: Context, url: BStr, partial = false, quiet = false): boolean {
    this.protocol = this.host = this.path = this.username = this.password = null;
    const s = url.indexOf("://");
    if (s <= 0 && !partial) {
      if (!quiet) ctx.warning(`url has no scheme: ${url}`);
      return false;
    }
    const start = s < 0 ? 0 : s + 3;
    const cut = url.slice(start).search(/[/?#]/);
    const end = cut < 0 ? url.length : start + cut;
    const auth = url.slice(start, end);
    const at = auth.indexOf("@");
    if (at >= 0) {
      const who = auth.slice(0, at);
      const colon = who.indexOf(":");
      this.username = urlDecode(colon < 0 ? who : who.slice(0, colon));
      if (colon >= 0) this.password = urlDecode(who.slice(colon + 1));
    }
    if (s > 0) this.protocol = url.slice(0, s);
    const host = urlDecode(auth.slice(at + 1));
    if (!partial || host !== "") this.host = host;
    const path = url.slice(end).replace(/^\/+/, "");
    if (path !== "") this.path = urlDecode(path).replace(/([^/])\/+$/, "$1");
    for (const [name, v] of [["username", this.username], ["password", this.password], ["protocol", this.protocol], ["host", this.host], ["path", this.path]] as const) {
      if (v?.includes("\n")) {
        if (!quiet) ctx.warning(`url contains a newline in its ${name} component: ${url}`);
        return false;
      }
    }
    return true;
  }

  /** Read attributes up to an empty line; false when a line makes no sense. */
  read(ctx: Context, text: BStr, from: "caller" | "helper"): boolean {
    for (const raw of text.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line === "") break;
      const eq = line.indexOf("=");
      if (eq < 0) {
        ctx.warning(`invalid credential line: ${line}`);
        return false;
      }
      const value = line.slice(eq + 1);
      switch (line.slice(0, eq)) {
        case "username": this.username = value; break;
        case "password": this.password = value; break;
        case "credential": this.credential = value; break;
        case "protocol": this.protocol = value; break;
        case "host": this.host = value; break;
        case "path": this.path = value; break;
        case "authtype": this.authType = value; break;
        case "oauth_refresh_token": this.refreshToken = value; break;
        case "ephemeral": this.ephemeral = flag("ephemeral", value); break;
        case "continue": this.multistage = flag("continue", value); break;
        case "quit": this.quit = flag("quit", value); break;
        case "wwwauth[]": this.wwwAuth.push(value); break;
        case "state[]": (from === "caller" ? this.state : this.answeredState).push(value); break;
        case "capability[]": {
          const cap = value === "authtype" ? this.authCap : value === "state" ? this.stateCap : null;
          if (cap) cap[from === "caller" ? "asked" : "answered"] = true;
          break;
        }
        case "password_expiry_utc": {
          const n = parseInt(value, 10);
          this.expiry = Number.isFinite(n) && n > 0 && n < Number.MAX_SAFE_INTEGER ? n : null;
          break;
        }
        case "url":
          if (!this.fromUrl(ctx, value)) throw fatal(`credential url cannot be parsed: ${value}`, "INVALID_ARGUMENT");
          break;
      }
    }
    return true;
  }

  write(to: "get" | "store" | "response", checkReturn = false): BStr {
    let out = "";
    const put = (key: string, v: BStr | null, required = false): void => {
      if (v === null) {
        if (required) throw new Error(`credential value for ${key} is missing`);
        return;
      }
      if (v.includes("\n")) throw fatal(`credential value for ${key} contains newline`, "INVALID_ARGUMENT");
      if (checkReturn && v.includes("\r")) {
        throw fatal(`credential value for ${key} contains carriage return\nIf this is intended, set \`credential.protectProtocol=false\``, "INVALID_ARGUMENT");
      }
      out += `${key}=${v}\n`;
    };
    const has = (c: Capability): boolean => c.asked && (to !== "response" || c.answered);
    if (has(this.authCap)) put("capability[]", "authtype");
    if (has(this.stateCap)) put("capability[]", "state");
    if (has(this.authCap)) {
      put("authtype", this.authType);
      put("credential", this.credential);
      if (this.ephemeral) put("ephemeral", "1");
    }
    put("protocol", this.protocol);
    put("host", this.host);
    put("path", this.path);
    put("username", this.username);
    put("password", this.password);
    put("oauth_refresh_token", this.refreshToken);
    if (this.expiry !== null) put("password_expiry_utc", String(this.expiry));
    for (const w of this.wwwAuth) put("wwwauth[]", w);
    if (has(this.stateCap)) {
      if (this.multistage) put("continue", "1");
      for (const s of to === "response" ? this.answeredState : this.state) put("state[]", s);
    }
    return out;
  }

  /** For prompts: "https://user@host/path". */
  describe(safe: boolean): BStr {
    if (this.protocol === null) return "";
    const enc = (s: BStr, keep: RegExp): BStr => (safe ? s.replace(keep, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")) : s);
    let d = `${this.protocol}://`;
    if (this.username !== null) d += enc(this.username, /[^A-Za-z0-9\-._~]/g) + "@";
    if (this.host !== null) d += enc(this.host, /[^A-Za-z0-9\-._:[\]]/g);
    if (this.path !== null) d += "/" + enc(this.path, /[^A-Za-z0-9\-._~/]/g);
    return d;
  }

  dropSecrets(): void {
    this.password = this.credential = this.refreshToken = this.expiry = null;
    this.ephemeral = false;
  }
  /** Continue a login of several rounds with what the helper said last. */
  nextRound(): void {
    this.state = this.answeredState;
    this.answeredState = [];
    this.wwwAuth = [];
    this.credential = null;
  }
}

function flag(name: string, v: BStr): boolean {
  const b = parseBool(v);
  if (b === null) throw fatal(`bad boolean config value '${v}' for '${name}'`, "CONFIG_INVALID");
  return b;
}

/** Lets an embedding program answer in place of helper programs and prompts. */
export interface CredentialProvider {
  get(c: Credential): Promise<void> | void;
  approve?(c: Credential): Promise<void> | void;
  reject?(c: Credential): Promise<void> | void;
}

interface Settings {
  helpers: BStr[];
  sanitizePrompt: boolean;
  protectProtocol: boolean;
  interactive: boolean;
}

/** Finds, saves and forgets logins the way the configuration says. */
export class Credentials {
  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  /** Complete `c` from helpers, then by asking. */
  fill(c: Credential, allCaps = false): void {
    if (c.complete) return;
    const s = this.settings(c);
    if (allCaps) c.authCap.asked = c.stateCap.asked = true;
    c.answeredState = [];
    c.multistage = false;
    for (const h of s.helpers) {
      this.call(c, h, "get", s);
      if (c.expiry !== null && c.expiry < this.ctx.platform.now() / 1000) {
        c.password = null;
        c.expiry = null;
      }
      if (c.complete) {
        c.wwwAuth = [];
        return;
      }
      if (c.quit) throw fatal(`credential helper '${h}' told us to quit`, "ABORTED");
    }
    if (s.interactive) {
      if (c.username === null) c.username = this.ask("Username", c, s, true);
      if (c.password === null) c.password = this.ask("Password", c, s, false);
    }
    if (c.username === null || c.password === null) throw fatal("unable to get password from user", "AUTH_REQUIRED");
  }

  approve(c: Credential): void {
    if (c.approved || !c.complete) return;
    if (c.expiry !== null && c.expiry < this.ctx.platform.now() / 1000) return;
    const s = this.settings(c);
    for (const h of s.helpers) this.call(c, h, "store", s);
    c.approved = true;
  }

  reject(c: Credential): void {
    const s = this.settings(c);
    for (const h of s.helpers) this.call(c, h, "erase", s);
    c.username = null;
    c.dropSecrets();
    c.approved = false;
  }

  private settings(c: Credential): Settings {
    if (c.host === null) throw fatal("refusing to work with credential missing host field", "INVALID_ARGUMENT");
    if (c.protocol === null) throw fatal("refusing to work with credential missing protocol field", "INVALID_ARGUMENT");
    const s: Settings = { helpers: [], sanitizePrompt: true, protectProtocol: true, interactive: true };
    let useHttpPath = false;
    const target = normalizeUrl(c.describe(true));
    const before = { protocol: c.protocol, host: c.host, path: c.path, username: c.username };
    for (const e of this.config.entries) {
      if (!e.key.startsWith("credential.")) continue;
      const last = e.key.lastIndexOf(".");
      if (last > 10) {
        const pattern = e.key.slice(11, last);
        const p = normalizeUrl(pattern, true);
        if ("error" in p || "error" in target) {
          const want = new Credential();
          if (!want.fromUrl(this.ctx, pattern, true)) {
            this.ctx.warning(`skipping credential lookup for key: ${e.key.slice(0, last)}`);
            continue;
          }
          const ok = (["protocol", "host", "path", "username"] as const).every((k) => want[k] === null || want[k] === before[k]);
          if (!ok) continue;
        } else if (!matchUrl(target, p)) continue;
      }
      const name = e.key.slice(last + 1);
      if (e.value === null) {
        const at = e.origin === "command line" ? `unable to parse '${e.key}' from command-line config` : `bad config variable '${e.key}' in file '${e.file}' at line ${e.line}`;
        throw new GitError("CONFIG_INVALID", `missing value for '${e.key}'\nfatal: ${at}`);
      }
      const bool = (): boolean => {
        const b = parseBool(e.value);
        if (b === null) throw fatal(`bad boolean config value '${e.value}' for '${e.key}'`, "CONFIG_INVALID");
        return b;
      };
      if (name === "helper") {
        if (e.value === "") s.helpers = [];
        else s.helpers.push(e.value);
      } else if (name === "username") {
        if (before.username === null) c.username = e.value;
      } else if (name === "usehttppath") useHttpPath = bool();
      else if (name === "sanitizeprompt") s.sanitizePrompt = bool();
      else if (name === "protectprotocol") s.protectProtocol = bool();
      else if (name === "interactive") s.interactive = parseBool(e.value) ?? !/^never$/i.test(e.value);
    }
    if (!useHttpPath && (c.protocol === "http" || c.protocol === "https")) c.path = null;
    return s;
  }

  private call(c: Credential, helper: BStr, op: "get" | "store" | "erase", s: Settings): void {
    const cmd = helper.startsWith("!") ? helper.slice(1) : isAbs(helper) ? helper : `git credential-${helper}`;
    const input = c.write(op === "get" ? "get" : "store", s.protectProtocol);
    const r = this.ctx.run([`${cmd} ${op}`], { shell: true, stdin: unbin(input), stdout: op === "get" ? "pipe" : "ignore" });
    if (op === "get" && r.status === 0) c.read(this.ctx, bin(r.stdout), "helper");
  }

  private ask(what: string, c: Credential, s: Settings, echo: boolean): BStr {
    const d = c.describe(s.sanitizePrompt);
    return askUser(this.ctx, this.config, d === "" ? `${what}: ` : `${what} for '${d}': `, echo);
  }
}

/** Ask through the configured program, or on the terminal. */
export function askUser(ctx: Context, config: Config | null, prompt: BStr, echo: boolean): BStr {
  const program = ctx.env["GIT_ASKPASS"] ?? config?.get("core.askpass") ?? ctx.env["SSH_ASKPASS"] ?? "";
  if (program !== "") {
    const r = ctx.run([program, prompt], {});
    if (r.error !== undefined) {
      if (program.includes("/")) ctx.report("fatal: ", `cannot exec '${program}': ${strerror({ code: r.error })}`);
      else ctx.error(`cannot run ${program}: ${strerror({ code: r.error })}`);
    } else if (r.status !== 0) ctx.error(`unable to read askpass response from '${program}'`);
    else return bin(r.stdout).split(/[\r\n]/, 1)[0]!;
  }
  const what = prompt.replace(/: $/, "");
  if (!ctx.envBool("GIT_TERMINAL_PROMPT", true)) throw fatal(`could not read ${what}: terminal prompts disabled`, "AUTH_REQUIRED");
  try {
    if (!ctx.platform.askTerminal) throw Object.assign(new Error("no terminal"), { code: "ENXIO" });
    return ctx.platform.askTerminal(prompt, echo);
  } catch (e) {
    throw fatal(`could not read ${what}: ${strerror(e)}`, "AUTH_REQUIRED");
  }
}
