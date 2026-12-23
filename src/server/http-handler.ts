import type { Context, Env } from "../context.js";
import { LOCAL_ENV } from "../submodule/repo.js";
import { Pipe } from "../transport/pipe.js";
import { urlDecode } from "../transport/url.js";
import { fromHeader, fromText, toText, type BStr } from "../util/bytes.js";
import type { MemoryOutput } from "../util/io.js";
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
   * Who sends a request. Named users may push unless a repository says otherwise.
   * An answer, such as one with status 401, turns the request down.
   */
  user?: (request: Request) => string | null | Response | Promise<string | null | Response>;
  /** Gets what a server would write to its log. */
  log?: (text: string) => void;
}

export type HttpHandler = (request: Request) => Promise<Response>;

/** Serves repositories to git clients over HTTP. `context` makes the surroundings for one request. */
export function httpHandler(context: (env: Env) => Context, o: HttpHandlerOptions): HttpHandler {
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
    const body = new Pipe();
    const headers = new Headers();
    let status = 200;
    let turn = Promise.resolve();
    return new Promise((done, fail) => {
      const reply = answerHttp(
        ctx,
        {
          method: request.method,
          protocol: "HTTP/1.1",
          path: resolve(ctx.abs(fromText(o.root)), path.slice(1)),
          query: fromText(url.search.slice(1)),
          type: header("content-type") ?? "",
          encoding: header("content-encoding") ?? "",
          length: header("content-length"),
          body: fromStream(request.body),
        },
        {
          status: (code) => (status = code),
          header: (name, value) => headers.append(name, value),
          start: () => done(new Response(request.method === "HEAD" || status === 204 ? null : toStream(body), { status, headers })),
          write: (data) => void (turn = body.write(data)),
          flush: () => turn,
        },
      );
      reply
        .catch(fail)
        .finally(() => body.end())
        .finally(() => {
          const said = (ctx.stderr as MemoryOutput).text();
          if (said !== "") o.log?.(toText(said));
        })
        .catch(() => {});
    });
  };
}

/** The path that an address stands for; null for one that could lead out of the served directory. */
function place(path: string): BStr | null {
  const p = urlDecode(fromText(path));
  return p.includes("\0") || !/^(\/(?!\.{0,2}(\/|$))[^/]*)+\/?$/.test(p) ? null : p;
}
