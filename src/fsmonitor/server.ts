import type { Repository } from "../repository.js";
import type { Connection, Listener, Watcher } from "../platform/types.js";
import { PacketReader } from "../transport/pktline.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { removeFile } from "../util/fsutil.js";
import { LockFile } from "../util/lock.js";
import { unlessStopped } from "../util/until.js";
import { ChangeLog } from "./change-log.js";
import { daemonListens } from "./client.js";
import { socketPath } from "./place.js";
import { TreeWatch } from "./tree-watch.js";
import { frame } from "./wire.js";

/** Watches a work tree and tells other commands which paths changed. */
export class MonitorServer {
  private readonly socket: BStr;
  private readonly log: ChangeLog;
  private readonly watcher: Watcher;
  private readonly tree: TreeWatch;
  private listener: Listener | null = null;
  /** The files that have to stay what they are. */
  private readonly own = new Map<BStr, number>();
  private finish: (failure: unknown) => void = () => {};

  constructor(private readonly repo: Repository) {
    const { ctx } = repo;
    const { platform } = ctx;
    if (!platform.watcher || !platform.network?.listen) throw fatal("fsmonitor--daemon not supported on this platform", "UNSUPPORTED");
    this.socket = socketPath(repo);
    this.log = new ChangeLog(ctx);
    this.watcher = platform.watcher(() => this.resync());
    this.tree = new TreeWatch(ctx.fs, this.watcher, repo.requireWorkTree(), {
      changed: (p) => this.log.note(p),
      shaken: () => this.check(),
      failed: (e) => this.finish(e),
    });
  }

  /** Serve until somebody tells us to stop or the repository goes away. */
  async run(): Promise<void> {
    const { ctx, gitDir } = this.repo;
    const done = new Promise<unknown>((resolve) => (this.finish = resolve));
    const lock = LockFile.take(ctx, this.socket);
    try {
      // Whoever left this one behind is gone.
      if (!daemonListens(this.repo)) removeFile(ctx.fs, this.socket);
      this.tree.start();
      this.listener = await ctx.platform.network!.listen!({ path: this.socket }, (c) => void this.serve(c).catch(() => c.close()));
    } finally {
      lock.rollback();
    }
    for (const p of [this.repo.requireWorkTree(), gitDir, this.socket]) this.own.set(p, ctx.fs.stat(p)?.ino ?? 0);
    const socketName = this.socket.slice(this.socket.lastIndexOf("/") + 1);
    const dirName = gitDir.slice(gitDir.lastIndexOf("/") + 1);
    this.watcher.add(gitDir, (name, moved) => {
      if (moved && (name === socketName || name === dirName)) this.check();
    });
    ctx.trace.log("FSMONITOR", `Watching: worktree '${this.repo.requireWorkTree()}'`);
    const failure = await unlessStopped(ctx.platform.stop, done);
    this.tree.stop();
    if (this.isOurs(this.socket)) removeFile(ctx.fs, this.socket);
    this.listener.close();
    if (failure) throw failure;
  }

  private isOurs(path: BStr): boolean {
    return this.repo.ctx.fs.stat(path)?.ino === this.own.get(path);
  }
  private check(): void {
    for (const p of this.own.keys()) if (!this.isOurs(p)) return this.finish(null);
  }

  /** Events were lost, so nothing we know is worth anything. */
  private resync(): void {
    this.log.restart();
    try {
      this.tree.start();
    } catch (e) {
      this.finish(e);
    }
  }

  private async serve(c: Connection): Promise<void> {
    const r = new PacketReader(c.source);
    r.errPackets = false;
    let command = "";
    for (;;) {
      const p = await r.read();
      if (p === null) return c.close();
      if (typeof p === "string") break;
      command += bin(p);
    }
    command = command.split("\0", 1)[0]!;
    let answer = "";
    if (command !== "quit") {
      const { trace } = this.repo.ctx;
      trace.log("FSMONITOR", `requested token: ${command}`);
      if (command === "flush") this.log.restart();
      else await this.watcher.settled();
      answer = this.log.since(command);
      trace.log("FSMONITOR", `response token: ${answer.slice(0, answer.indexOf("\0"))}`);
    }
    await c.sink.write(unbin(frame(answer)));
    await c.sink.end();
    if (command === "quit") this.finish(null);
  }
}
