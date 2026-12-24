import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { addRemote, type AddOptions, removeRemote, renameRemote } from "../remotes/manage.js";
import { deleteRemoteHead, setRemoteHead } from "../remotes/head.js";
import { pruneRemote } from "../remotes/prune.js";
import { changeUrl, knownRemote, trackBranches } from "../remotes/settings.js";
import { showRemote } from "../remotes/show.js";
import type { Repository } from "../repository.js";
import { runGit } from "../cli/nested.js";
import { remotesOf } from "../transport/remote.js";
import type { BStr } from "../util/bytes.js";
import { ExitError, fatal } from "../util/errors.js";

const USAGE = [
  "git remote [-v | --verbose]",
  "git remote add [-t <branch>] [-m <master>] [-f] [--tags | --no-tags] [--mirror=<fetch|push>] <name> <url>",
  "git remote rename [--[no-]progress] <old> <new>",
  "git remote remove <name>",
  "git remote set-head <name> (-a | --auto | -d | --delete | <branch>)",
  "git remote [-v | --verbose] show [-n] <name>",
  "git remote prune [-n | --dry-run] <name>",
  "git remote [-v | --verbose] update [-p | --prune] [(<group> | <remote>)...]",
  "git remote set-branches [--add] <name> <branch>...",
  "git remote get-url [--push] [--all] <name>",
  "git remote set-url [--push] <name> <newurl> [<oldurl>]",
  "git remote set-url --add <name> <newurl>",
  "git remote set-url --delete <name> <url>",
];

type Sub = (c: Invocation, args: BStr[], verbose: boolean) => Promise<number> | number;

export async function remote(c: Invocation): Promise<number> {
  let verbose = false;
  let run: Sub | null = null;
  const p = new Options(c.ctx, USAGE).bool("v,verbose", "be verbose; must be placed before a subcommand", (v) => (verbose = v));
  const subs: Record<string, Sub> = {
    add, rename, rm: remove, remove, "set-head": setHead, "set-branches": setBranches, "get-url": getUrl, "set-url": setUrl, show, prune, update,
  };
  for (const [name, f] of Object.entries(subs)) p.sub(name, () => (run = f), "", name === "rm" ? { complete: "never" } : {});
  const rest = p.parse(c.args, { subOptional: true });
  if (run) return (run as Sub)(c, rest, verbose);
  if (rest.length) throw p.usageError(`unknown subcommand: \`${rest[0]!}'`);
  return listRemotes(c.repo, verbose);
}

function listRemotes(repo: Repository, verbose: boolean): number {
  const { ctx, config } = repo;
  const all = remotesOf(repo).all().sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const r of all) {
    if (!verbose) ctx.out(`${r.name}\n`);
    else if (!r.urls.length && !r.pushUrls.length) ctx.out(`${r.name}\t\n`);
    else {
      const filter = config.get(`remote.${r.name}.partialclonefilter`);
      ctx.out(`${r.name}\t${r.urls[0] ?? ""} (fetch)${filter === null ? "" : ` [${filter}]`}\n`);
      for (const u of r.pushTargets) ctx.out(`${r.name}\t${u} (push)\n`);
    }
  }
  return 0;
}

const add: Sub = (c, args) => {
  const { ctx } = c;
  const o: AddOptions = { url: "", track: [], master: null, tags: null, mirror: "none", fetch: false };
  const p = new Options(ctx, ["git remote add [<options>] <name> <url>"])
    .bool("f,fetch", "fetch the remote branches", (v) => (o.fetch = v))
    .bool("tags", "import all tags and associated objects when fetching\nor do not fetch any tag at all (--no-tags)", (v) => (o.tags = v))
    .str("t,track", "branch", "branch(es) to track", (v) => (o.track = v === null ? [] : [...o.track, v]))
    .str("m,master", "branch", "master branch", (v) => (o.master = v))
    .opt("mirror", "", "set up remote as a mirror to push to or fetch from", (v, off) => {
      if (off) o.mirror = "none";
      else if (v === null) {
        ctx.warning("--mirror is dangerous and deprecated; please\n\t use --mirror=fetch or --mirror=push instead");
        o.mirror = "both";
      } else if (v === "fetch" || v === "push") o.mirror = v;
      else {
        ctx.error(`unknown --mirror argument: ${v}`);
        throw new ExitError(129);
      }
    }, { hint: "(push|fetch)" });
  const [name, url, ...more] = p.parse(args);
  if (url === undefined || more.length) throw p.usageError();
  o.url = url;
  return addRemote(c.repo, name!, o);
};

const rename: Sub = (c, args) => {
  let progress = c.ctx.stderr.isTTY;
  const p = new Options(c.ctx, ["git remote rename [--[no-]progress] <old> <new>"]).bool("progress", "force progress reporting", (v) => (progress = v));
  const [from, to, ...more] = p.parse(args);
  if (to === undefined || more.length) throw p.usageError();
  return renameRemote(c.repo, from!, to, { progress });
};

const remove: Sub = (c, args) => {
  const p = new Options(c.ctx, ["git remote remove <name>"]);
  const rest = p.parse(args);
  if (rest.length !== 1) throw p.usageError();
  return removeRemote(c.repo, rest[0]!);
};

const setHead: Sub = (c, args) => {
  let auto = false;
  let del = false;
  const p = new Options(c.ctx, ["git remote set-head <name> (-a | --auto | -d | --delete | <branch>)"])
    .bool("a,auto", "set refs/remotes/<name>/HEAD according to remote", (v) => (auto = v))
    .bool("d,delete", "delete refs/remotes/<name>/HEAD", (v) => (del = v));
  const rest = p.parse(args);
  const [name, branch] = rest;
  if (rest.length === 2 && !auto && !del) return setRemoteHead(c.repo, name!, branch!);
  if (rest.length !== 1 || auto === del) throw p.usageError();
  return auto ? setRemoteHead(c.repo, name!, null) : deleteRemoteHead(c.repo, name!);
};

const setBranches: Sub = (c, args) => {
  let more = false;
  const p = new Options(c.ctx, ["git remote set-branches <name> <branch>...", "git remote set-branches --add <name> <branch>..."]).bool("add", "add branch", (v) => (more = v));
  const [name, ...branches] = p.parse(args);
  if (name === undefined) {
    c.ctx.error("no remote specified");
    throw p.usageError();
  }
  const r = knownRemote(c.repo, name);
  return trackBranches(c.repo, name, { branches, mirror: r.mirror, add: more }) ? 0 : 1;
};

const getUrl: Sub = (c, args) => {
  let push = false;
  let all = false;
  const p = new Options(c.ctx, ["git remote get-url [--push] [--all] <name>"])
    .bool("push", "query push URLs rather than fetch URLs", (v) => (push = v))
    .bool("all", "return all URLs", (v) => (all = v));
  const rest = p.parse(args);
  if (rest.length !== 1) throw p.usageError();
  const r = knownRemote(c.repo, rest[0]!);
  const urls = push ? r.pushTargets : r.urls;
  for (const u of all ? urls : urls.slice(0, 1)) c.ctx.out(`${u}\n`);
  return 0;
};

const setUrl: Sub = (c, args) => {
  let push = false;
  let more = false;
  let del = false;
  const p = new Options(c.ctx, ["git remote set-url [--push] <name> <newurl> [<oldurl>]", "git remote set-url --add <name> <newurl>", "git remote set-url --delete <name> <url>"])
    .bool("push", "manipulate push URLs", (v) => (push = v))
    .bool("add", "add URL", (v) => (more = v))
    .bool("delete", "delete URLs", (v) => (del = v));
  const rest = p.parse(args);
  if (more && del) throw fatal("--add --delete doesn't make sense", "INVALID_ARGUMENT");
  if (rest.length < 2 || rest.length > (more || del ? 2 : 3)) throw p.usageError();
  const [name, url, old = null] = rest;
  changeUrl(c.repo, knownRemote(c.repo, name!), { push, how: more ? "add" : del ? "delete" : "set", url: url!, old });
  return 0;
};

const show: Sub = async (c, args, verbose) => {
  let query = true;
  const names = new Options(c.ctx, ["git remote show [<options>] <name>"]).flag("n", "do not query remotes", () => (query = false)).parse(args);
  if (!names.length) return listRemotes(c.repo, verbose);
  for (const n of names) await showRemote(c.repo, n, { query });
  return 0;
};

const prune: Sub = async (c, args) => {
  let dryRun = false;
  const p = new Options(c.ctx, ["git remote prune [<options>] <name>"]).bool("n,dry-run", "dry run", (v) => (dryRun = v));
  const names = p.parse(args);
  if (!names.length) throw p.usageError();
  let status = 0;
  for (const n of names) status |= await pruneRemote(c.repo, n, { dryRun });
  return status;
};

const update: Sub = async (c, args, verbose) => {
  const { ctx, repo } = c;
  let pruning: boolean | null = null;
  const names = new Options(ctx, ["git remote update [<options>] [<group> | <remote>]..."]).bool("p,prune", "prune remotes after fetching", (v) => (pruning = v)).parse(args);
  if (!names.length) names.push("default");
  if (names.at(-1) === "default" && !repo.config.has("remotes.default")) names.splice(-1, 1, "--all");
  const cmd = ["fetch", ...(pruning === null ? [] : [pruning ? "--prune" : "--no-prune"]), ...(verbose ? ["-v"] : []), "--multiple", ...names];
  ctx.stdout.flush();
  return (await runGit(ctx, cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" })).status ? 1 : 0;
};
