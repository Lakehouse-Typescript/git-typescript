import type { Config } from "../config/config.js";
import { normalizeUrl, type NormalUrl } from "../config/urlmatch.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import { combineFilters, parseFilter, type FilterSpec } from "../revision/filter.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import { wildmatch } from "../util/wildmatch.js";
import { promisorRemotes } from "./lazy-fetch.js";
import { encodeField, fieldNames, type PromisorField } from "./promisor-info.js";
import { isValidRemoteName } from "./remote.js";
import { urlDecode } from "./url.js";

/** What a server says about a remote that has the objects it leaves out. */
interface Offer {
  name: BStr;
  url: BStr;
  fields: ReadonlyMap<string, BStr>;
}

/** An address that a server may tell us to use. */
interface Allowed {
  /** Our name for such remotes. */
  name: BStr | null;
  url: NormalUrl;
}

const NUMBERS = 20;

/** The promisor remotes of a server that this repository agrees to use. Setting them up is part of that. */
export function acceptPromisors(repo: Repository, value: BStr, again = false): Offer[] {
  const { ctx } = repo;
  const policy = readPolicy(ctx, repo.config);
  const allowed = readAllowed(ctx, repo.config);
  if (policy === "none" && !allowed.length) return [];
  const check = fieldNames(ctx, repo.config, "promisor.checkFields", again);
  const store = fieldNames(ctx, repo.config, "promisor.storeFields", again);
  return offers(ctx, value).filter((offer) => {
    const ours = decide(repo, offer, policy, allowed, check);
    if (ours === null) return false;
    if (knownUrl(repo, ours) !== null) keepFields(repo, ours, offer, store);
    if (!repo.acceptedPromisors.includes(ours)) repo.acceptedPromisors.push(ours);
    return true;
  });
}

/** The answer that names the accepted ones. */
export function promisorReply(accepted: readonly Offer[]): BStr | null {
  return accepted.length ? accepted.map((o) => encodeField(o.name)).join(";") : null;
}

/** What --filter=auto stands for: leave out all that the accepted remotes have. */
export function automaticFilter(ctx: Context, accepted: readonly Offer[]): FilterSpec | null {
  let all: FilterSpec | null = null;
  for (const o of accepted) {
    const text = o.fields.get("partialCloneFilter");
    if (!text) continue;
    try {
      all = combineFilters(ctx, all, parseFilter(text));
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      ctx.warning(`promisor remote '${o.name}' advertised invalid filter '${text}': ${e.message}`);
    }
  }
  return all;
}

type Policy = "none" | "all" | "knownname" | "knownurl";

function readPolicy(ctx: Context, config: Config): Policy {
  const v = config.get("promisor.acceptfromserver");
  if (v === null) return "none";
  const p = v.toLowerCase();
  if (p === "none" || p === "all" || p === "knownname" || p === "knownurl") return p;
  ctx.warning(`unknown '${v}' value for 'promisor.acceptfromserver' config option`);
  return "none";
}

function readAllowed(ctx: Context, config: Config): Allowed[] {
  return config.list("promisor.acceptfromserverurl").flatMap((v) => {
    const eq = v.indexOf("=");
    const name = eq < 0 ? null : v.slice(0, eq);
    const pattern = v.slice(eq + 1);
    const from = `in '${v}' from promisor.acceptFromServerUrl config`;
    if (name !== null && !isValidRemoteName(name)) {
      ctx.warning(`invalid remote name '${name}' before '=' sign ${from}`);
      return [];
    }
    const url = normalizeUrl(pattern, true);
    if ("error" in url) {
      ctx.warning(`invalid url pattern '${pattern}' ${from}`);
      return [];
    }
    return [{ name, url }];
  });
}

function offers(ctx: Context, value: BStr): Offer[] {
  return value.split(";").flatMap((raw) => {
    const fields = new Map<string, BStr>();
    for (const part of raw.split(",")) {
      const eq = part.indexOf("=");
      if (eq < 0) ctx.warning(`invalid element '${part}' from remote info`);
      else fields.set(part.slice(0, eq), urlDecode(part.slice(eq + 1)));
    }
    const name = fields.get("name");
    const url = fields.get("url");
    if (name && url) return [{ name, url, fields }];
    ctx.warning(`server advertised a promisor remote without a name or URL: '${raw}', ignoring this remote`);
    return [];
  });
}

/** The address of a promisor remote that is set up here. */
function knownUrl(repo: Repository, name: BStr): BStr | null {
  return promisorRemotes(repo).includes(name) ? repo.config.get(`remote.${name}.url`) || null : null;
}

/** Our name for a remote on offer; null to do without it. */
function decide(repo: Repository, offer: Offer, policy: Policy, allowed: readonly Allowed[], check: readonly PromisorField[]): BStr | null {
  const { config, ctx } = repo;
  const { name } = offer;
  const known = knownUrl(repo, name);
  const url = normalizeUrl(offer.url);
  const rule = "error" in url ? undefined : allowed.find((a) => covers(a.url, url));
  if (rule && known === null) return adopt(repo, offer, rule.name ?? nameFor(url as NormalUrl));
  const agreed = !check.length || (known !== null && check.every((f) => (config.get(`remote.${name}.${f.toLowerCase()}`) || null) === (offer.fields.get(f) ?? "")));
  const same = known === offer.url;
  if (agreed && ((rule && same) || policy === "all" || (policy === "knownname" && known !== null) || (policy === "knownurl" && same))) return name;
  if (known !== null && !same && (rule || policy === "knownurl")) ctx.warning(`known remote named '${name}' but with URL '${known}' instead of '${offer.url}', ignoring this remote`);
  return null;
}

/** Wildcards may stand for any part of the host or of the path. */
function covers(pattern: NormalUrl, url: NormalUrl): boolean {
  return pattern.scheme === url.scheme && pattern.port === url.port && wildmatch(pattern.host, url.host) && wildmatch(pattern.path, url.path);
}

function nameFor(url: NormalUrl): BStr {
  const path = url.path.replace(/\/+$/, "").replace(/\.git$/, "");
  return `promisor-auto-${url.host}-${url.port}${path}`.replace(/[^A-Za-z0-9]+/g, "-").replace(/-$/, "");
}

/** Set up a remote, or find it when it is there already under a name like the one wanted. */
function adopt(repo: Repository, offer: Offer, wanted: BStr): BStr | null {
  const { ctx, configFile } = repo;
  for (let i = 0; i < NUMBERS; i++) {
    const name = i ? `${wanted}-${i}` : wanted;
    const url = repo.config.get(`remote.${name}.url`);
    if (url !== null && url !== offer.url) continue;
    if (url === null) {
      ctx.err(`Auto-creating promisor remote '${name}' for URL '${offer.url}'\n`);
      configFile.set(`remote.${name}.url`, offer.url);
    }
    if (!repo.config.bool(`remote.${name}.promisor`)) configFile.set(`remote.${name}.promisor`, "true");
    if (repo.config.get(`remote.${name}.advertisedas`) !== offer.name) configFile.set(`remote.${name}.advertisedAs`, offer.name);
    repo.reloadConfig();
    return name;
  }
  ctx.warning(`too many remotes accepted with name like '${wanted}-X', ignoring this remote`);
  return null;
}

/** Take over what the server says about a remote of ours. */
function keepFields(repo: Repository, name: BStr, offer: Offer, store: readonly PromisorField[]): void {
  const { ctx } = repo;
  for (const f of store) {
    const value = offer.fields.get(f);
    const old = repo.config.get(`remote.${name}.${f.toLowerCase()}`) || null;
    if (value === undefined || value === old) continue;
    const no = f === "token" ? (/[\x00-\x1f\x7f]/.test(value) ? `invalid token '${value}' for remote '${name}' will not be stored` : null) : unusable(value, name);
    if (no !== null) {
      ctx.warning(no);
      continue;
    }
    ctx.err(`Storing new ${f === "token" ? "token" : "filter"} from server for remote '${name}'.\n    '${old ?? ""}' -> '${value}'\n`);
    repo.configFile.set(`remote.${name}.${f}`, value);
    repo.reloadConfig();
  }
}

function unusable(filter: BStr, name: BStr): BStr | null {
  try {
    parseFilter(filter);
    return null;
  } catch (e) {
    if (!(e instanceof GitError)) throw e;
    return `invalid filter '${filter}' for remote '${name}' will not be stored: ${e.message}`;
  }
}
