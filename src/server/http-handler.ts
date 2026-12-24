import type { HttpHandler, HttpHandlerOptions } from "../api/http.js";
import { Context, type Env } from "../context.js";
import { stoppable } from "../api/stoppable.js";
import type { ByteSource, Platform } from "../platform/types.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import { Pipe } from "../transport/pipe.js";
import { urlDecode } from "../transport/url.js";
import { fromHeader, fromText, toText, type BStr } from "../util/bytes.js";
import { MemoryOutput, PipeClosed } from "../util/io.js";
import { resolve } from "../util/paths.js";
import { fromStream, toStream } from "../util/streams.js";
import { unlessStopped } from "../util/until.js";
import { answerHttp } from "./http-backend.js";

/** A request that was let in, with its surroundings, in a form that another thread can take. */
export interface HttpCall {
  env: Env;
  cwd: BStr;
  method: string;
  /** Directory or file that the address stands for. */
  path: BStr;
  query: BStr;
  type: BStr;
  encoding: BStr;
  length: BStr | null;
  body: ReadableStream<Uint8Array> | null;
}
export interface HttpReply {
  status: number;
  headers: [string, string][];
  body: ReadableStream<Uint8Array<ArrayBuffer>> | null;
}

/** What a web server says about a request. */
const ABOUT_REQUEST = ["REMOTE_USER", "REMOTE_ADDR", "GIT_HTTP_EXPORT_ALL", "GIT_PROTOCOL", "HTTP_GIT_PROTOCOL"];

/**
 * Serves repositories to git clients over HTTP. `context` makes the surroundings for one request, and `answer`
 * does the work once it is clear who asks for what.
 */
export function httpHandler(context: () => Context, answer: (call: HttpCall, signal: AbortSignal) => Promise<HttpReply>, o: HttpHandlerOptions): HttpHandler {
  const prefix = (o.prefix ?? "").replace(/\/+$/, "");
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname.startsWith(`${prefix}/`) ? place(url.pathname.slice(prefix.length)) : null;
    if (path === null) return new Response(null, { status: 404 });
    const user = (await o.user?.(request)) ?? null;
    if (user !== null && typeof user !== "string") return user;
    const header = (name: string): BStr | null => {
      const v = request.headers.get(name);
      return v === null ? null : fromHeader(v);
    };
    const env: Env = {};
    if (user !== null) env["REMOTE_USER"] = fromText(user);
    if (o.exportAll) env["GIT_HTTP_EXPORT_ALL"] = "";
    const protocol = header("git-protocol");
    if (protocol !== null) env["GIT_PROTOCOL"] = protocol;
    const ctx = context();
    // Only the address says which repository is meant, and only the request who asks.
    for (const k of [...LOCAL_ENV.filter((n) => !n.startsWith("GIT_CONFIG")), ...ABOUT_REQUEST]) delete ctx.env[k];
    Object.assign(ctx.env, env);
    const { status, headers, body } = await answer({
      env: ctx.env,
      cwd: ctx.cwd,
      method: request.method,
      path: resolve(ctx.abs(fromText(o.root)), path.slice(1)),
      query: fromText(url.search.slice(1)),
      type: header("content-type") ?? "",
      encoding: header("content-encoding") ?? "",
      length: header("content-length"),
      body: request.body,
    }, request.signal);
    if (status === 403 && o.user && user === null && /\/git-receive-pack$|[?&]service=git-receive-pack(?:&|$)/.test(url.pathname + url.search)) {
      await body?.cancel();
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="git"' } });
    }
    return new Response(body, { status, headers });
  };
}

export interface Listening {
  /** Gets what a server would write to its log. */
  log(text: string): void;
  /** All is sent. */
  over?(): void;
  /** Fires when the client has gone. */
  signal: AbortSignal;
}

/** Answers one request. */
export function answerCall(platform: Platform, call: HttpCall, on: Listening): Promise<HttpReply> {
  // Somebody who does not read on is not waiting for the rest either.
  const unread = new AbortController();
  const signal = AbortSignal.any([on.signal, unread.signal]);
  const ctx = new Context({ platform: stoppable(platform, signal), env: call.env, cwd: call.cwd, stdout: new MemoryOutput(), stderr: new MemoryOutput() });
  const out = new Pipe([], () => unread.abort(new PipeClosed()));
  const headers: [string, string][] = [];
  let status = 200;
  let started = false;
  let turn = Promise.resolve();
  const incoming = fromStream(call.body);
  const body: ByteSource = { ...incoming, read: () => unlessStopped(signal, incoming.read()) };
  return new Promise((done, fail) => {
    const start = (): void => {
      const silent = call.method === "HEAD" || status === 204;
      if (silent) out.close();
      started = true;
      done({ status, headers, body: silent ? null : toStream(out) });
    };
    const write = (data: Uint8Array): void => {
      if (out.closed) throw new PipeClosed();
      turn = out.write(data);
    };
    const end = (e?: unknown): void => {
      if (e !== undefined && !signal.aborted) {
        ctx.report("fatal: ", e instanceof Error ? e.message : String(e));
        if (started) out.fail(new Error("the answer could not be completed"));
        else fail(e);
      }
      void out.end();
      ctx.runExitHandlers();
      ctx.release();
      const said = (ctx.stderr as MemoryOutput).text();
      if (said !== "" && !signal.aborted) on.log(toText(said));
      on.over?.();
    };
    answerHttp(ctx, { ...call, protocol: "HTTP/1.1", body }, { status: (code) => (status = code), header: (name, value) => headers.push([name, value]), start, write, flush: () => unlessStopped(signal, turn) }).then(() => end(), end);
  });
}

/** The path that an address stands for; null for one that could lead out of the served directory. */
function place(path: string): BStr | null {
  const p = urlDecode(fromText(path));
  return p.includes("\0") || !/^(\/(?!\.{0,2}(\/|$))[^/]*)+\/?$/.test(p) ? null : p;
}
