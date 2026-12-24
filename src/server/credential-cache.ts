import type { Context } from "../context.js";
import type { Connection, Listener } from "../platform/types.js";
import { drain } from "../transport/pktline.js";
import { Credential } from "../transport/credential.js";
import { covers } from "../transport/credential-store.js";
import { bin, unbin, type BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";
import { unlessStopped } from "../util/until.js";

interface Kept {
  c: Credential;
  /** Milliseconds since the epoch. */
  until: number;
}

/** How long to stay without anything to remember. */
const IDLE_MS = 30_000;

/** Keeps logins in memory for a while and hands them to clients on a socket. Resolves when there is nothing left to do. */
export async function serveCredentials(ctx: Context, socket: BStr, ready: () => void): Promise<void> {
  const { network } = ctx.platform;
  if (!network?.listen) throw fatal("unix sockets are not available", "UNSUPPORTED");
  let kept: Kept[] = [];
  let finish = (): void => {};
  const done = new Promise<void>((r) => (finish = r));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = (): number => ctx.platform.now();

  const plan = (): void => {
    clearTimeout(timer);
    kept = kept.filter((k) => k.until > now());
    const next = kept.length ? Math.min(...kept.map((k) => k.until)) - now() : IDLE_MS;
    timer = setTimeout(() => {
      const idle = kept.length === 0;
      kept = kept.filter((k) => k.until > now());
      if (idle) finish();
      else plan();
    }, Math.min(Math.max(next, 0), 0x7fffffff));
  };

  const answer = (text: BStr): { reply: BStr; exit?: boolean } => {
    const m = /^action=([^\n]*)\ntimeout=(-?\d+)\n/.exec(text);
    if (!m) {
      ctx.warning(`cache client sent bogus ${text.startsWith("action=") ? "timeout" : "action"} line: ${text.split("\n", 1)[0]}`);
      return { reply: "" };
    }
    if (m[1] === "exit") return { reply: "", exit: true };
    const c = new Credential();
    if (!c.read(ctx, text.slice(m[0].length), "caller")) return { reply: "" };
    if (m[1] === "get") {
      const hit = kept.find((k) => k.until > now() && covers(c, k.c))?.c;
      if (!hit) return { reply: "" };
      let out = "capability[]=authtype\n";
      if (hit.username !== null) out += `username=${hit.username}\n`;
      if (hit.password !== null) out += `password=${hit.password}\n`;
      if (c.authCap.asked) {
        if (hit.authType !== null) out += `authtype=${hit.authType}\n`;
        if (hit.credential !== null) out += `credential=${hit.credential}\n`;
      }
      if (hit.expiry !== null) out += `password_expiry_utc=${hit.expiry}\n`;
      if (hit.refreshToken !== null) out += `oauth_refresh_token=${hit.refreshToken}\n`;
      return { reply: out };
    }
    if (m[1] === "erase") kept = kept.filter((k) => !covers(c, k.c, true));
    else if (m[1] === "store") {
      const seconds = Number(m[2]);
      if (seconds < 0) ctx.warning("cache client didn't specify a timeout");
      else if (!c.complete) ctx.warning("cache client gave us a partial credential");
      else if (!c.ephemeral) {
        kept = kept.filter((k) => !covers(c, k.c));
        kept.push({ c, until: now() + seconds * 1000 });
      }
    } else ctx.warning(`cache client sent unknown action: ${m[1]}`);
    return { reply: "" };
  };

  let listener: Listener;
  const serve = async (conn: Connection): Promise<void> => {
    try {
      const { reply, exit } = answer(bin(await drain(conn.source)));
      if (exit) {
        // The client waits for the end of the stream, so the socket has to be gone by then.
        listener.close();
        finish();
      }
      if (reply !== "") await conn.sink.write(unbin(reply));
      await conn.sink.end();
      plan();
    } catch {
      // a client that went away is no concern of ours
    } finally {
      conn.close();
    }
  };
  listener = await network.listen({ path: socket }, (c) => void serve(c));
  ready();
  plan();
  await unlessStopped(ctx.platform.stop, done);
  clearTimeout(timer);
  listener.close();
}
