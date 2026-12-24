import type { Invocation } from "../cli/command.js";
import { Options } from "../cli/options.js";
import { checkSettings } from "../config/check.js";
import { parseObjectStorage, parseRefStorage } from "../format.js";
import { combineFilters, parseFilter } from "../revision/filter.js";
import { protectedConfig } from "../setup.js";
import { cloneRepository, type CloneOptions } from "../transport/clone.js";
import { isDeepening } from "../transport/fetch-common.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

export async function clone(c: Invocation): Promise<number> {
  const { ctx } = c;
  const o: CloneOptions = {
    dir: null, verbosity: 0, progress: false, bare: false, mirror: false, checkout: true, remote: null, branch: null, revision: null, local: null, hardlinks: true, shared: false, references: [], dissociate: false, template: null,
    separateDir: null, refs: null, objects: null, config: [], history: {}, singleBranch: null, tags: true, filter: null, rejectShallow: null, sparse: false, uploadPack: null, serverOptions: [], submodules: null, jobs: null,
    shallowSubmodules: false, remoteSubmodules: false, filterSubmodules: null, bundleUri: null,
  };
  let progress: boolean | null = null;
  let depth: BStr | null = null;
  let since: BStr | null = null;
  let not: BStr[] = [];
  let refFormat: BStr | null = null;
  let objectFormat: BStr | null = null;
  const recurse = (v: BStr | null, off: boolean): void => {
    if (off) o.submodules = null;
    else (o.submodules ??= []).push(v ?? "");
  };
  const reference = (optional: boolean) => (v: BStr | null): void => {
    if (v === null) o.references = o.references.filter((r) => r.optional !== optional);
    else o.references.push({ path: v, optional });
  };
  const cli = new Options(ctx, ["git clone [<options>] [--] <repo> [<dir>]"])
    .verbosity(() => o.verbosity, (n) => (o.verbosity = n))
    .bool("progress", "force progress reporting", (v) => (progress = v))
    .bool("reject-shallow", "don't clone shallow repository", (v) => (o.rejectShallow = v))
    .bool("n,no-checkout", "don't create a checkout", (v) => (o.checkout = !v))
    .bool("bare", "create a bare repository", (v) => (o.bare = v))
    .bool("naked", "create a bare repository", (v) => (o.bare = v), { hidden: true })
    .bool("mirror", "create a mirror repository (implies --bare)", (v) => (o.mirror = v))
    .bool("l,local", "to clone from a local repository", (v) => (o.local = v))
    .bool("no-hardlinks", "don't use local hardlinks, always copy", (v) => (o.hardlinks = !v))
    .bool("s,shared", "setup as shared repository", (v) => (o.shared = v))
    .opt("recurse-submodules", "pathspec", "initialize submodules in the clone", recurse)
    .opt("recursive", "pathspec", "alias of --recurse-submodules", recurse, { aliasOf: "recurse-submodules" })
    .int("j,jobs", "n", "number of submodules cloned in parallel", (n) => (o.jobs = n))
    .str("template", "template-directory", "directory from which templates will be used", (v) => (o.template = v))
    .str("reference", "repo", "reference repository", reference(false))
    .str("reference-if-able", "repo", "reference repository", reference(true))
    .bool("dissociate", "use --reference only while cloning", (v) => (o.dissociate = v))
    .str("o,origin", "name", "use <name> instead of 'origin' to track upstream", (v) => (o.remote = v))
    .str("b,branch", "branch", "checkout <branch> instead of the remote's HEAD", (v) => (o.branch = v))
    .str("revision", "rev", "clone single revision <rev> and check out", (v) => (o.revision = v))
    .str("u,upload-pack", "path", "path to git-upload-pack on the remote", (v) => (o.uploadPack = v))
    .str("depth", "depth", "create a shallow clone of that depth", (v) => (depth = v))
    .str("shallow-since", "time", "create a shallow clone since a specific time", (v) => (since = v))
    .str("shallow-exclude", "ref", "deepen history of shallow clone, excluding ref", (v) => (not = v === null ? [] : [...not, v]))
    .bool("single-branch", "clone only one branch, HEAD or --branch", (v) => (o.singleBranch = v))
    .bool("tags", "clone tags, and make later fetches not to follow them", (v) => (o.tags = v))
    .bool("shallow-submodules", "any cloned submodules will be shallow", (v) => (o.shallowSubmodules = v))
    .str("separate-git-dir", "gitdir", "separate git dir from working tree", (v) => (o.separateDir = v))
    .str("ref-storage-format", "format", "specify the reference storage format to use", (v) => (refFormat = v))
    .str("object-storage-format", "format", "specify the object storage format to use", (v) => (objectFormat = v))
    .str("ref-format", "format", "alias of --ref-storage-format", (v) => (refFormat = v), { hidden: true })
    .str("c,config", "key=value", "set config inside the new repository", (v) => (o.config = v === null ? [] : [...o.config, v]))
    .str("server-option", "server-specific", "option to transmit", (v) => (o.serverOptions = v === null ? [] : [...o.serverOptions, v]))
    .mode("4,ipv4", "use IPv4 addresses only", () => (o.family = 4))
    .mode("6,ipv6", "use IPv6 addresses only", () => (o.family = 6))
    .str("filter", "args", "object filtering", (v) => {
      o.filter = v === null ? null : combineFilters(ctx, o.filter, parseFilter(v, { auto: true }));
    })
    .bool("also-filter-submodules", "apply partial clone filters to submodules", (v) => (o.filterSubmodules = v))
    .bool("remote-submodules", "any cloned submodules will use their remote-tracking branch", (v) => (o.remoteSubmodules = v))
    .bool("sparse", "initialize sparse-checkout file to include only files at root", (v) => (o.sparse = v))
    .str("bundle-uri", "uri", "a URI for downloading bundles before fetching from origin remote", (v) => (o.bundleUri = v));
  const args = cli.parse(c.args);

  if (args.length > 2) throw cli.usageFatal("Too many arguments.");
  if (!args.length) throw cli.usageFatal("You must specify a repository to clone.");
  if (depth !== null && !(Number(depth) >= 1)) throw fatal(`depth ${depth} is not a positive number`, "INVALID_ARGUMENT");
  if (depth !== null) o.history.depth = Number(depth);
  if (since !== null) o.history.since = since;
  if (not.length) o.history.not = not;
  if (refFormat !== null && !(o.refs = parseRefStorage(refFormat))) throw fatal(`unknown ref storage format '${refFormat}'`, "INVALID_ARGUMENT");
  if (objectFormat !== null && !(o.objects = parseObjectStorage(objectFormat))) throw fatal(`unknown object storage format '${objectFormat}'`, "INVALID_ARGUMENT");
  if (o.separateDir !== null && (o.bare || o.mirror)) throw fatal("options '--bare' and '--separate-git-dir' cannot be used together", "USAGE");
  if (o.bundleUri !== null && isDeepening(o.history)) throw fatal("options '--bundle-uri' and '--depth/--shallow-since/--shallow-exclude' cannot be used together", "USAGE");
  o.dir = args[1] ?? null;
  o.progress = progress ?? (ctx.stderr.isTTY && o.verbosity >= 0);
  checkSettings(ctx, protectedConfig(ctx));
  return cloneRepository(ctx, args[0]!, o);
}
