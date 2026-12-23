import type { Oid } from "../objects/hash.js";
import { Repository } from "../repository.js";
import { isGitDir, openLayout } from "../setup.js";
import { bin, trimEndBytes } from "../util/bytes.js";
import { dirname } from "../util/paths.js";

/** What the refs of the repositories we borrow objects from point at. All of it is complete here too. */
export function alternateTips(repo: Repository): Oid[] {
  const { ctx, config, algo } = repo;
  const out: Oid[] = [];
  const command = config.get("core.alternaterefscommand");
  const prefixes = (config.get("core.alternaterefsprefixes") ?? "").split(/[ \t\n]+/).filter((p) => p);
  for (const dir of repo.odb.directories().slice(1)) {
    if (!/\/objects\/?$/.test(dir)) continue;
    const gitDir = dirname(dir.replace(/\/$/, ""));
    if (!isGitDir(ctx, gitDir)) continue;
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
