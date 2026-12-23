import { isNullOid } from "../objects/hash.js";
import type { Repository } from "../repository.js";
import { advise } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { GitError } from "../util/errors.js";
import type { RemoteRef } from "./remote-refs.js";
import type { Remote } from "./remote.js";

type Mode = { how: "never" | "create" | "warn" | "always"; unless: BStr | null };

/** Whether and how refs/remotes/<name>/HEAD keeps up with the server's HEAD. */
export function headMode(repo: Repository, remote: Remote): Mode {
  const { config, ctx } = repo;
  let mode: Mode = { how: "create", unless: null };
  const read = (v: BStr | null, own: boolean): void => {
    if (v === null) return;
    const word = v.toLowerCase();
    if (word === "never" || word === "create" || word === "warn" || word === "always") mode = { how: word, unless: null };
    else if (own && v.startsWith("warn-if-not-")) mode = { how: "warn", unless: v.slice(12) };
    else ctx.warning(`unrecognized ${own ? "" : "fetch."}followRemoteHEAD value '${v}' ignored`);
  };
  read(config.get("fetch.followremotehead"), false);
  read(remote.followRemoteHead, true);
  return mode;
}

/** Point our idea of the remote's HEAD to where it is now, or tell the user that it moved. */
export function followHead(repo: Repository, remote: Remote, theirs: readonly RemoteRef[], mode: Mode, o: { quiet: boolean; action: BStr }): void {
  const { ctx, refs } = repo;
  const { name } = remote;
  if (mode.how === "never") return;
  const target = headTarget(theirs);
  if (target === null) return;
  // The HEAD of a mirror is its own.
  const mirror = remote.mirror && repo.bare;
  const room = mirror ? "refs/heads/" : `refs/remotes/${name}/`;
  const ours = mirror ? "HEAD" : `${room}HEAD`;
  const tracking = room + target;
  if (!refs.exists(tracking)) return;
  const t = refs.transaction();
  t.symref(ours, tracking, mirror || mode.how === "always" ? undefined : null, { message: o.action });
  try {
    t.commit();
    return;
  } catch (e) {
    // There is one already, or it cannot be written; neither spoils the fetch.
    if (!(e instanceof GitError)) throw e;
  }
  const now = refs.symref(ours);
  if (mode.how !== "warn" || now === tracking || mode.unless === target || o.quiet) return;
  if (now?.startsWith(room)) ctx.out(`'HEAD' at '${name}' is '${target}', but we have '${now.slice(room.length)}' locally.\n`);
  else if (now === null) ctx.out(`'HEAD' at '${name}' is '${target}', but we have a detached HEAD pointing to '${refs.oid(ours)}' locally.\n`);
  else return;
  advise(
    ctx,
    repo.config,
    "fetchRemoteHEADWarn",
    `Run 'git remote set-head ${name} ${target}' to follow the change, or modify\neither of the 'remote.${name}.followRemoteHEAD' or 'fetch.followRemoteHEAD'\nconfiguration variables to handle the situation differently.\n\nUsing this specific setting\n\n    git config set remote.${name}.followRemoteHEAD warn-if-not-${target}\n\nwill suppress the warning until the remote changes HEAD to something else.`,
  );
}

/** The branch that a server's HEAD stands for, as far as that can be told; of several the `usual` one. */
export function headTarget(theirs: readonly RemoteRef[], usual: BStr | null = null): BStr | null {
  const head = theirs.find((r) => r.name === "HEAD");
  if (!head || (isNullOid(head.oid) && !head.pending)) return null;
  if (head.target !== undefined) return head.target.startsWith("refs/heads/") ? head.target.slice(11) : null;
  const same = theirs.filter((r) => r.name.startsWith("refs/heads/") && r.oid === head.oid).map((r) => r.name.slice(11));
  return same.length === 1 ? same[0]! : ([usual, "main", "master"].find((n) => n !== null && same.includes(n)) ?? same[0] ?? null);
}
