import { Context, type Env } from "../context.js";
import type { Platform } from "../platform/types.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import { Pipe } from "../transport/pipe.js";
import { urlDecode } from "../transport/url.js";
import { fromHeader, fromText, toText, type BStr } from "../util/bytes.js";
import { MemoryOutput } from "../util/io.js";
import { resolve } from "../util/paths.js";
import { fromStream, toStream } from "../util/streams.js";
import { answerHttp } from "./http-backend.js";

export interface HttpHandlerOptions {
  /** Directory with the repositories that are served. */
  root: string;
  /** Part of the URL path that comes before the path of a repository, such as "/git". */
  prefix?: string;
  /** Serve every repository, not only those with a file git-daemon-export-ok. */
  exportAll?: boolean;
  /**
   * Who sends a request; null for a guest. Guests may fetch, and named users may push too, unless a repository says
   * otherwise. A guest who pushes is asked for a login. An answer, such as one with status 401, turns the request down.
   */
  user?: (request: Request) => string | null | Response | Promise<string | null | Response>;
  /** Gets what a server would write to its log. */
  log?: (text: string) => void;
}

export type HttpHandler = (request: Request) => Promise<Response>;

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

/**
 * Serves repositories to git clients over HTTP. `context` makes the surroundings for one request, and `answer`
 * does the work once it is clear who asks for what.
 */
export function httpHandler(context: (env: Env) => Context, answer: (call: HttpCall) => Promise<HttpReply>, o: HttpHandlerOptions): HttpHandler {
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
    const ctx = context(env);
    // Only the address says which repository is meant.
    for (const k of LOCAL_ENV) if (!k.startsWith("GIT_CONFIG")) delete ctx.env[k];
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
    });
    if (status === 403 && o.user && user === null && /\/git-receive-pack$|[?&]service=git-receive-pack(?:&|$)/.test(url.pathname + url.search)) {
      await body?.cancel();
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="git"' } });
    }
    return new Response(body, { status, headers });
  };
}

/** Answers one request. `log` gets what a server would write to its log, and `over` says that all is sent. */
export function answerCall(platform: Platform, call: HttpCall, on: { log(text: string): void; over?(): void }): Promise<HttpReply> {
  const ctx = new Context({ platform, env: call.env, cwd: call.cwd, stdout: new MemoryOutput(), stderr: new MemoryOutput() });
  const out = new Pipe();
  const headers: [string, string][] = [];
  let status = 200;
  let turn = Promise.resolve();
  return new Promise((done, fail) => {
    const reply = answerHttp(
      ctx,
      { ...call, protocol: "HTTP/1.1", body: fromStream(call.body) },
      {
        status: (code) => (status = code),
        header: (name, value) => headers.push([name, value]),
        start: () => done({ status, headers, body: call.method === "HEAD" || status === 204 ? null : toStream(out) }),
        write: (data) => void (turn = out.write(data)),
        flush: () => turn,
      },
    );
    reply
      .catch(fail)
      .finally(() => out.end())
      .finally(() => {
        const said = (ctx.stderr as MemoryOutput).text();
        if (said !== "") on.log(toText(said));
        on.over?.();
      })
      .catch(() => {});
  });
}

/** The path that an address stands for; null for one that could lead out of the served directory. */
function place(path: string): BStr | null {
  const p = urlDecode(fromText(path));
  return p.includes("\0") || !/^(\/(?!\.{0,2}(\/|$))[^/]*)+\/?$/.test(p) ? null : p;
}
