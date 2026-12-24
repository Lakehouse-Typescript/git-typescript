import type { Repository } from "../repository.js";
import { isNullOid } from "../objects/hash.js";
import { revisions } from "../revision/parse.js";
import { adviceOn } from "../util/advice.js";
import type { BStr } from "../util/bytes.js";
import { autoColor, colorWhen, RED, RESET } from "../util/color.js";
import type { PushReport, PushUpdate } from "./push-match.js";
import { anonymizeUrl } from "./url.js";

/** "refs/heads/main" as people call it. */
export function prettyRef(name: BStr): BStr {
  return name.replace(/^refs\/(heads|tags|remotes)\//, "");
}

/** Color for bad news on stderr, "" for none. */
function alarm(repo: Repository, slot: "color.push" | "color.transport", detail: string): BStr {
  const { ctx, config } = repo;
  const e = config.entry(slot) ?? config.entry("color.ui");
  const when = e ? colorWhen(e.value, e.key) : "auto";
  if (when === "never" || (when === "auto" && !autoColor(ctx, config, ctx.stderr))) return "";
  return config.color(`${slot}.${detail}`, RED);
}

/** The last word on a push that did not work out. */
export function reportFailedPush(repo: Repository, url: BStr, updates: readonly PushUpdate[]): void {
  const color = alarm(repo, "color.push", "error");
  // Without updates it did not get as far as the server.
  if (updates.length || repo.ctx.failure === null) repo.ctx.because("PUSH_REJECTED");
  repo.ctx.err(`${color}error: failed to push some refs to '${anonymizeUrl(url)}'${color === "" ? "" : RESET}\n`);
}

/** The table of what a push did. */
export class PushTable {
  private headed = false;
  private readonly color: BStr;
  private readonly width: number;

  constructor(
    private readonly repo: Repository,
    private readonly url: BStr,
    private readonly o: { verbose: boolean; porcelain: boolean; updates: readonly PushUpdate[] },
  ) {
    this.color = alarm(repo, "color.transport", "rejected");
    const names = revisions(repo);
    this.width = Math.max(17, ...o.updates.map((u) => 2 * Math.max(...[u.old, u.new].map((x) => (isNullOid(x) ? 0 : names.abbrev(x).length))) + 3));
  }

  print(): void {
    const { updates, verbose, porcelain } = this.o;
    if (verbose || porcelain) for (const u of updates) if (u.status === "up-to-date") this.one(u);
    for (const u of updates) if (u.status === "ok") this.one(u);
    for (const u of updates) if (u.status !== "ok" && u.status !== "up-to-date" && u.status !== "none" && u.status !== "unheard") this.one(u);
  }

  private one(u: PushUpdate): void {
    if ((u.status === "ok" || u.status === "refused") && u.reports.length) for (const r of u.reports) this.line(u, r);
    else this.line(u, {});
  }

  private line(u: PushUpdate, r: PushReport): void {
    const reject = (word: BStr, why: BStr | null): void => this.row("!", word, u, r, why, true);
    switch (u.status) {
      case "up-to-date": this.row("=", "[up to date]", u, r, null, false); break;
      case "ok": this.done(u, r); break;
      case "no-delete": reject("[rejected]", "remote does not support deleting refs"); break;
      case "non-fast-forward": reject("[rejected]", "non-fast-forward"); break;
      case "already-exists": reject("[rejected]", "already exists"); break;
      case "fetch-first": reject("[rejected]", "fetch first"); break;
      case "needs-force": reject("[rejected]", "needs force"); break;
      case "stale": reject("[rejected]", "stale info"); break;
      case "updated-since": reject("[rejected]", "remote ref updated since checkout"); break;
      case "shallow": reject("[rejected]", "new shallow roots not allowed"); break;
      case "atomic": reject("[rejected]", "atomic push failed"); break;
      case "refused": reject("[remote rejected]", u.message); break;
      case "waiting": reject("[remote failure]", "remote failed to report status"); break;
      case "none":
      case "unheard": break;
    }
  }

  private done(u: PushUpdate, r: PushReport): void {
    const name = r.name ?? u.name;
    const old = r.old ?? u.old;
    const now = r.new ?? u.new;
    if (isNullOid(u.new)) this.row("-", "[deleted]", u, r, null, false);
    else if (isNullOid(old)) {
      const what = name.startsWith("refs/tags/") ? "[new tag]" : name.startsWith("refs/heads/") ? "[new branch]" : "[new reference]";
      this.row("*", what, u, r, null, false);
    } else {
      const names = revisions(this.repo);
      const forced = r.forced ?? (r.name === undefined && r.old === undefined && u.forced);
      this.row(forced ? "+" : " ", `${names.abbrev(old)}${forced ? "..." : ".."}${names.abbrev(now)}`, u, r, forced ? "forced update" : null, false);
    }
  }

  private row(flag: BStr, summary: BStr, u: PushUpdate, r: PushReport, why: BStr | null, bad: boolean): void {
    const { ctx } = this.repo;
    const { porcelain } = this.o;
    const to = r.name ?? u.name;
    const say = (s: BStr): void => (porcelain ? ctx.out(s) : ctx.err(s));
    if (!this.headed) {
      this.headed = true;
      say(`To ${anonymizeUrl(this.url)}\n`);
    }
    const from = u.from ?? (u.status === "ok" || u.status === "refused" ? null : "(delete)");
    const note = why === null ? "" : ` (${why})`;
    if (porcelain) {
      say(`${flag}\t${from ?? ""}:${to}\t${summary}${note}\n`);
      return;
    }
    const hue = bad ? this.color : "";
    const end = hue === "" ? "" : RESET;
    const names = from === null ? prettyRef(to) : `${prettyRef(from)} -> ${prettyRef(to)}`;
    say(` ${hue}${flag} ${summary.padEnd(this.width)}${end} ${names}${note}\n`);
  }
}

/** Advice for updates that were held back, most to the point first. */
export function pushAdvice(repo: Repository, updates: readonly PushUpdate[]): void {
  const { ctx, config } = repo;
  if (!adviceOn(ctx, config, "pushUpdateRejected")) return;
  const head = repo.headRef();
  const held = (status: PushUpdate["status"]): PushUpdate[] => updates.filter((u) => u.status === status);
  const behind = held("non-fast-forward");
  const note = "See the 'Note about fast-forwards' in 'git push --help' for details.";
  const say = (key: string, text: BStr): void => {
    if (adviceOn(ctx, config, key)) ctx.hint(text);
  };
  if (behind.some((u) => u.name === head)) {
    say("pushNonFFCurrent", `Updates were rejected because the tip of your current branch is behind\nits remote counterpart. If you want to integrate the remote changes,\nuse 'git pull' before pushing again.\n${note}`);
  } else if (behind.length) {
    say("pushNonFFMatching", `Updates were rejected because a pushed branch tip is behind its remote\ncounterpart. If you want to integrate the remote changes, use 'git pull'\nbefore pushing again.\n${note}`);
  } else if (held("already-exists").length) {
    say("pushAlreadyExists", "Updates were rejected because the tag already exists in the remote.");
  } else if (held("fetch-first").length) {
    say("pushFetchFirst", `Updates were rejected because the remote contains work that you do not\nhave locally. This is usually caused by another repository pushing to\nthe same ref. If you want to integrate the remote changes, use\n'git pull' before pushing again.\n${note}`);
  } else if (held("needs-force").length) {
    say("pushNeedsForce", "You cannot update a remote ref that points at a non-commit object,\nor update a remote ref to make it point at a non-commit object,\nwithout using the '--force' option.");
  } else if (held("updated-since").length) {
    say("pushRefNeedsUpdate", "Updates were rejected because the tip of the remote-tracking branch has\nbeen updated since the last checkout. If you want to integrate the\nremote changes, use 'git pull' before pushing again.\n" + note);
  }
}
