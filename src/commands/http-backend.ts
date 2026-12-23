import type { Invocation } from "../cli/command.js";
import type { Context } from "../context.js";
import { answerHttp, type HttpReply } from "../server/http-backend.js";
import { inputSource } from "../server/wire.js";
import type { BStr } from "../util/bytes.js";
import { fatal } from "../util/errors.js";

const REASONS: Record<number, BStr> = { 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 415: "Unsupported Media Type", 500: "Internal Server Error" };

/** One request, handed over by a web server in the environment and on standard input. */
export async function httpBackend(c: Invocation): Promise<number> {
  const { ctx } = c;
  const { env } = ctx;
  const method = env["REQUEST_METHOD"];
  const ok = await answerHttp(
    ctx,
    {
      get method() {
        if (method === undefined) throw fatal("No REQUEST_METHOD from server");
        return method;
      },
      protocol: env["SERVER_PROTOCOL"] ?? "",
      get path() {
        return requested(ctx);
      },
      query: env["QUERY_STRING"] ?? "",
      type: env["CONTENT_TYPE"] ?? "",
      encoding: env["HTTP_CONTENT_ENCODING"] ?? "",
      length: env["CONTENT_LENGTH"] || null,
      body: inputSource(ctx.stdin),
    },
    cgiReply(ctx),
  );
  return ok ? 0 : 1;
}

function requested(ctx: Context): BStr {
  const { GIT_PROJECT_ROOT: root, PATH_INFO: path, PATH_TRANSLATED: translated } = ctx.env;
  if (root) {
    if (!path) throw fatal("GIT_PROJECT_ROOT is set but PATH_INFO is not");
    // "..", "." and "//" could name something that the server means to keep to itself.
    if (!/^(\/(?!\.{0,2}(\/|$))[^/]*)+\/?$/.test(path)) throw fatal(`'${path}': aliased`);
    return root.replace(/\/+$/, "") + path;
  }
  if (translated) return translated;
  throw fatal("No GIT_PROJECT_ROOT or PATH_TRANSLATED from server");
}

function cgiReply(ctx: Context): HttpReply {
  const { stdout } = ctx;
  const header = (name: BStr, value: BStr): void => stdout.write(`${name}: ${value}\r\n`);
  return {
    status: (code) => header("Status", `${code} ${REASONS[code]!}`),
    header,
    start: () => stdout.write("\r\n"),
    write: (data) => stdout.write(data),
    flush: () => {
      stdout.flush();
      return Promise.resolve();
    },
  };
}
