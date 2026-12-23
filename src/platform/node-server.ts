import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeStream } from "node:stream/web";

/** Lets a handler of web requests, such as `git.httpHandler()`, answer for a Node.js server: `http.createServer(nodeListener(handler))`. */
export function nodeListener(handle: (request: Request) => Promise<Response>): (req: IncomingMessage, res: ServerResponse) => void {
  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const method = req.method ?? "GET";
    const secure = "encrypted" in req.socket;
    const body = method === "GET" || method === "HEAD" ? {} : { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" };
    const r = await handle(new Request(new URL(req.url ?? "/", `${secure ? "https" : "http"}://${req.headers.host ?? "localhost"}`), { method, headers, ...body } as RequestInit));
    res.writeHead(r.status, [...r.headers].flat());
    if (r.body) await pipeline(Readable.fromWeb(r.body as NodeStream), res);
    else res.end();
  };
  return (req, res) => {
    answer(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  };
}
