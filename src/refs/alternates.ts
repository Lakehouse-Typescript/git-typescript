import { badVariable, type Config } from "../config/config.js";
import type { Oid } from "../objects/hash.js";
import { Repository } from "../repository.js";
import { isGitDir, openLayout } from "../setup.js";
import { bin, trimEndBytes, type BStr } from "../util/bytes.js";
import { dirname } from "../util/paths.js";

function settingOf(config: Config, name: BStr): BStr | null {
  const e = config.entry(name.toLowerCase());
  if (e?.value === null) throw badVariable(e, `missing value for '${name}'`, name);
  return e?.value ?? null;
}

/** What the refs of the repositories we borrow objects from point at. All of it is complete here too. */
export function alternateTips(repo: Repository): Oid[] {
  const { ctx, config, algo } = repo;
  const out: Oid[] = [];
  const own = ctx.fs.realpath(repo.commonDir);
  for (const dir of repo.odb.directories().slice(1)) {
    if (!/\/objects\/?$/.test(dir)) continue;
    const gitDir = dirname(dir.replace(/\/$/, ""));
    if (!isGitDir(ctx, gitDir)) continue;
    // Our own objects can be an alternate of a temporary place. Shallow history is not complete.
    if (ctx.fs.realpath(gitDir) === own || (ctx.fs.stat(`${gitDir}/shallow`)?.size ?? 0) > 0) continue;
    const command = settingOf(config, "core.alternateRefsCommand");
    const prefixes = (settingOf(config, "core.alternateRefsPrefixes") ?? "").split(/[ \t\n]+/).filter((p) => p);
    if (command !== null) {
      const r = ctx.run([command, gitDir], { shell: true, stdin: "ignore" });
      for (const line of trimEndBytes(bin(r.stdout)).split("\n")) {
        if (line === "") continue;
        if (line.length !== algo.hexsz || !/^[0-9a-f]+$/.test(line)) {
          ctx.warning(`invalid line while parsing alternate refs: ${line}`);
          break;
        }
        out.push(line);
      }
      continue;
    }
    const env = { ...ctx.env };
    for (const k of ["GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"]) delete env[k];
    const inner = ctx.derive({ env });
    const other = new Repository(inner, openLayout(inner, gitDir, null));
    for (const r of other.refs.list()) {
      if (!prefixes.length || prefixes.some((p) => r.name.startsWith(p) && (p.endsWith("/") || r.name.length === p.length || r.name[p.length] === "/"))) out.push(r.oid!);
    }
    other.close();
  }
  return out;
}
