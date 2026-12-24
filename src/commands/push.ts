import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { badVariable, parseBool, type Config } from "../config/config.js";
import type { Context } from "../context.js";
import type { Repository } from "../repository.js";
import { protectedConfig } from "../setup.js";
import { push as run } from "../transport/push.js";
import { completeSpec, defaultPushSpecs, pushDefault } from "../transport/push-default.js";
import { parseLease, type Lease } from "../transport/push-check.js";
import { pushMany } from "../transport/push-many.js";
import { parseRefspecs } from "../transport/refspec.js";
import { remotesOf, type Remote } from "../transport/remote.js";
import type { SignPolicy } from "../transport/send-pack.js";
import { pushSubmodules, type PushRecursion } from "../submodule/push-all.js";
import { advise, adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

const USAGE = "git push [<options>] [<repository> [<refspec>...]]";

export async function push(c: Invocation & { repo: Repository }): Promise<number> {
  const { ctx } = c;
  const config = c.maybeRepo?.config ?? protectedConfig(ctx);
  const o = {
    verbosity: 0, repo: null as BStr | null, all: false, mirror: false, delete: false, tags: false, dryRun: false, porcelain: false, force: false,
    leases: [] as Lease[], ifIncludes: config.bool("push.useforceifincludes", false), recurse: configuredRecursion(ctx, config), thin: true, receivePack: null as BStr | null,
    setUpstream: false, progress: null as boolean | null, prune: false, verify: true, followTags: config.bool("push.followtags", false),
    signed: configuredSigning(ctx, config), atomic: false, options: null as BStr[] | null, family: undefined as 4 | 6 | undefined,
  };
  const cli = new Options(ctx, [USAGE])
    .verbosity(() => o.verbosity, (n) => (o.verbosity = n))
    .str("repo", "repository", "repository", (v) => (o.repo = v))
    .bool("all", "push all branches", (v) => (o.all = v))
    .bool("branches", "alias of --all", (v) => (o.all = v), { aliasOf: "all" })
    .bool("mirror", "mirror all refs", (v) => (o.mirror = v))
    .bool("d,delete", "delete refs", (v) => (o.delete = v))
    .bool("tags", "push tags (can't be used with --all or --branches or --mirror)", (v) => (o.tags = v))
    .bool("n,dry-run", "dry run", (v) => (o.dryRun = v))
    .bool("porcelain", "machine-readable output", (v) => (o.porcelain = v))
    .bool("f,force", "force updates", (v) => (o.force = v))
    .opt("force-with-lease", "<refname>:<expect>", "require old value of ref to be at this value", (v, off) => (off ? (o.leases = []) : o.leases.push(parseLease(c.repo, v))), { hint: "<refname>:<expect>" })
    .bool("force-if-includes", "require remote updates to be integrated locally", (v) => (o.ifIncludes = v))
    .call("recurse-submodules", "(check|on-demand|no)", "control recursive pushing of submodules", (v, off) => (o.recurse = off ? "no" : recursion(ctx, config, v, "recurse-submodules argument")), { hint: "(check|on-demand|no)" })
    .bool("thin", "use thin pack", (v) => (o.thin = v), { complete: "never" })
    .str("receive-pack", "receive-pack", "receive pack program", (v) => (o.receivePack = v))
    .str("exec", "receive-pack", "receive pack program", (v) => (o.receivePack = v))
    .bool("u,set-upstream", "set upstream for git pull/status", (v) => (o.setUpstream = v))
    .bool("progress", "force progress reporting", (v) => (o.progress = v))
    .bool("prune", "prune locally removed refs", (v) => (o.prune = v))
    .bool("no-verify", "bypass pre-push hook", (v) => (o.verify = !v))
    .bool("follow-tags", "push missing but relevant tags", (v) => (o.followTags = v))
    .opt("signed", "(yes|no|if-asked)", "GPG sign the push", (v, off) => (o.signed = off ? "no" : v === null ? "yes" : parseSigning(v)), { hint: "(yes|no|if-asked)" })
    .bool("atomic", "request atomic transaction on remote side", (v) => (o.atomic = v))
    .str("o,push-option", "server-specific", "option to transmit", (v) => (o.options = v === null ? [] : [...(o.options ?? []), v]))
    .flag("4,ipv4", "use IPv4 addresses only", () => (o.family = 4))
    .flag("6,ipv6", "use IPv6 addresses only", () => (o.family = 6));
  const args = cli.parse(c.args);
  const { repo } = c;
  pushDefault(repo);
  const options = o.options ?? config.list("push.pushoption", true);
  if (options.some((x) => x.includes("\n"))) throw fatal("push options must not have new line characters", "INVALID_ARGUMENT");
  cli.exclusive([o.delete, "--delete"], [o.tags, "--tags"], [o.all, "--all/--branches"], [o.mirror, "--mirror"]);
  if (o.delete && args.length < 2) throw fatal("--delete doesn't make sense without any refs", "INVALID_ARGUMENT");

  let [given = o.repo, ...refs] = args;
  if (given === "") throw fatal("bad repository ''", "INVALID_ARGUMENT");
  const group = given === null ? [] : remotesOf(repo).group(given);
  if (group.length > 1) {
    if (o.atomic) throw fatal("--atomic can only be used when pushing to one remote", "INVALID_ARGUMENT");
    return pushMany(repo, group, refs, o, options);
  }
  given = group[0] ?? given;
  const remote = remotesOf(repo).get(given, true);
  if (!remote || (given === null && remote.name === "")) {
    throw fatal(
      "No configured push destination.\nEither specify the URL from the command-line or configure a remote repository using\n\n    git remote add <name> <url>\n\nand then push using the remote name\n\n    git push <name>\n\nTo push to multiple remotes at once, configure a remote group using\n\n    git config remotes.<groupname> \"<remote1> <remote2>\"\n\nand then push using the group name\n\n    git push <groupname>\n",
      "NO_REMOTE",
    );
  }
  if (!remote.configured) refuseBranch(repo, given!);
  const mirror = o.mirror || remote.mirror;
  if (o.all && refs.length) throw fatal("--all can't be combined with refspecs", "INVALID_ARGUMENT");
  if (mirror && refs.length) throw fatal("--mirror can't be combined with refspecs", "INVALID_ARGUMENT");
  const specs = [...(o.tags ? ["refs/tags/*"] : []), ...named(repo, remote, refs, o.delete)];
  let setUpstream = o.setUpstream;
  if (!specs.length) {
    if (o.all) specs.push("refs/heads/*");
    else if (remote.pushRaw.length) specs.push(...remote.pushRaw);
    else if (mirror) specs.push("+refs/*:refs/*");
    else {
      const d = defaultPushSpecs(repo, remote, given !== undefined && !remote.configured && isAddress(repo, given));
      specs.push(...d.specs);
      setUpstream ||= d.setUpstream;
    }
  }
  const { recurse } = o;
  const parsed = parseRefspecs(specs, "push");
  let ok = true;
  for (const url of remote.pushTargets) {
    ok = (await run(repo, remote, url, parsed, {
      verbosity: o.verbosity,
      progress: o.progress ?? (ctx.stderr.isTTY && o.verbosity >= 0),
      porcelain: o.porcelain,
      dryRun: o.dryRun,
      force: o.force || mirror,
      leases: o.leases,
      forceIfIncludes: o.ifIncludes,
      prune: o.prune,
      mirror,
      followTags: o.followTags,
      setUpstream,
      atomic: o.atomic,
      thin: o.thin,
      signed: o.signed,
      pushOptions: options,
      noVerify: !o.verify,
      receivePack: o.receivePack ?? undefined,
      family: o.family,
      ...(recurse === "no" ? {} : { submodules: (updates) => pushSubmodules(repo, updates, { how: recurse, remote, refspecs: mirror || o.all ? [":"] : specs, dryRun: o.dryRun, options }) }),
      submodulesOnly: recurse === "only",
    })) && ok;
  }
  return ok ? 0 : 1;
}

/** Whether an argument leads to another place for certain: it has a path, and it is no directory or file here. */
function isAddress({ ctx }: Repository, given: BStr): boolean {
  return /^[^/]*\/[^]/.test(given) && !ctx.fs.stat(ctx.abs(given));
}

/** "origin/main" in place of a repository is a slip. */
function refuseBranch(repo: Repository, given: BStr): void {
  const { ctx } = repo;
  const m = /^([^/:]+)\/([^]+)$/.exec(given);
  if (!m || !remotesOf(repo).get(m[1]!)?.configured || ctx.fs.stat(ctx.abs(given)) || !adviceOn(ctx, repo.config, "pushRepoLooksLikeRef")) return;
  ctx.err(`fatal: '${given}' is not a valid push target\n`);
  advise(ctx, repo.config, "pushRepoLooksLikeRef", `Did you mean to use: git push ${m[1]!} ${m[2]!}?`);
  throw new ExitError(128);
}

/** Complaints come in the order of the arguments. */
function checked(spec: BStr): BStr {
  parseRefspecs([spec], "push");
  return spec;
}

/** Refspecs for the refs on the command line. */
function named(repo: Repository, remote: Remote, refs: readonly BStr[], remove: boolean): BStr[] {
  const out: BStr[] = [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    if (ref === "tag") {
      const tag = refs[++i];
      if (tag === undefined) throw fatal("tag shorthand without <tag>", "INVALID_ARGUMENT");
      out.push(checked(`${remove ? ":" : ""}refs/tags/${tag}`));
    } else if (remove) {
      if (ref === "" || ref.includes(":")) throw fatal("--delete only accepts plain target ref names", "INVALID_ARGUMENT");
      out.push(checked(`:${ref}`));
    } else out.push(checked(completeSpec(repo, remote, ref)));
  }
  return out;
}

function recursion(ctx: Context, config: Config, v: BStr, what: string): PushRecursion | "no" {
  // What push hands down to the submodules it visits.
  if (v === "only-is-on-demand") {
    if (configuredRecursion(ctx, config) !== "only") return configuredRecursion(ctx, config);
    ctx.warning("recursing into submodule with push.recurseSubmodules=only; using on-demand instead");
    return "on-demand";
  }
  if (v === "check" || v === "on-demand" || v === "only") return v;
  if (parseBool(v) === false) return "no";
  throw fatal(`bad ${what}: ${v}`, "INVALID_ARGUMENT");
}

function configuredRecursion(ctx: Context, config: Config): PushRecursion | "no" {
  let how: PushRecursion | "no" = "no";
  for (const e of config.entries) {
    if (e.key === "submodule.recurse") how = parseBool(e.value) ? "on-demand" : "no";
    else if (e.key === "push.recursesubmodules") how = recursion(ctx, config, e.value ?? "(null)", "push.recursesubmodules argument");
  }
  return how;
}

export function parseSigning(v: BStr): SignPolicy {
  const b = parseBool(v);
  if (b !== null) return b ? "yes" : "no";
  if (v.toLowerCase() === "if-asked") return "if-asked";
  throw fatal(`bad signed argument: ${v}`, "INVALID_ARGUMENT");
}

export function configuredSigning(ctx: Context, config: Config): SignPolicy {
  const e = config.entry("push.gpgsign");
  if (!e) return "no";
  const b = parseBool(e.value);
  if (b !== null) return b ? "yes" : "no";
  if (e.value?.toLowerCase() === "if-asked") return "if-asked";
  ctx.error("invalid value for 'push.gpgsign'");
  throw badVariable(e);
}
