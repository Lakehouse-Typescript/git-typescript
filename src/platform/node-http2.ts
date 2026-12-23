import type { ClientHttp2Session, ClientHttp2Stream } from "node:http2";
import type { Incoming } from "./node-http.js";
import { HttpError, type HttpRequest } from "./types.js";

const STREAM_FAILED = 92;
/** The server has not looked at the request. */
export const REFUSED = 7;
/** The server wants this request with the older version. */
export const OLDER_PLEASE = 13;
const REASONS = ["NO_ERROR", "PROTOCOL_ERROR", "INTERNAL_ERROR", "FLOW_CONTROL_ERROR", "SETTINGS_TIMEOUT", "STREAM_CLOSED", "FRAME_SIZE_ERROR", "REFUSED_STREAM", "CANCEL", "COMPRESSION_ERROR", "CONNECT_ERROR", "ENHANCE_YOUR_CALM", "INADEQUATE_SECURITY", "HTTP_1_1_REQUIRED"];
/** What only makes sense for a connection with one request at a time. */
const CONNECTION = new Set(["host", "connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"]);

/** The server gave up on one request; `reason` is its number for that. */
export class StreamError extends HttpError {
  constructor(
    id: number,
    readonly reason: number,
  ) {
    super(`HTTP/2 stream ${id} was not closed cleanly: ${REASONS[reason] ?? "unknown"} (err ${reason})`, STREAM_FAILED);
  }
}

/** Requests under way: an idle connection does not keep the program running. */
const underWay = new WeakMap<ClientHttp2Session, number>();
function count(session: ClientHttp2Session, change: 1 | -1): void {
  const n = (underWay.get(session) ?? 0) + change;
  underWay.set(session, n);
  if (n === 0) session.unref();
  else session.ref();
}

/** Send a request without its body. */
export function open(session: ClientHttp2Session, req: HttpRequest, target: string): { stream: ClientHttp2Stream; answer: Promise<Incoming> } {
  const headers: Record<string, string | string[]> = {
    ":method": req.method,
    ":scheme": "https",
    ":authority": req.headers.find(([k]) => k.toLowerCase() === "host")?.[1] ?? new URL(req.url).host,
    ":path": target,
  };
  for (const [name, value] of req.headers) {
    const k = name.toLowerCase();
    if (CONNECTION.has(k)) continue;
    const had = headers[k];
    headers[k] = had === undefined ? value : Array.isArray(had) ? [...had, value] : [had, value];
  }
  const stream = session.request(headers, { endStream: req.body === undefined, ...(req.signal ? { signal: req.signal } : {}) });
  count(session, 1);
  stream.once("close", () => count(session, -1));
  const broken = (): Error | null => (stream.rstCode ? new StreamError(stream.id ?? 0, stream.rstCode) : null);
  const answer = new Promise<Incoming>((resolve, reject) => {
    stream.on("response", (...[h, , raw]: [Record<string, unknown>, number?, string[]?]) => {
      const all = raw ?? Object.entries(h).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).flatMap((x) => [k, String(x)]));
      const shown = all.flatMap((k, i) => (i % 2 === 0 && !k.startsWith(":") ? [k, all[i + 1]!] : []));
      resolve({ stream, status: Number(h[":status"]), statusText: "", version: "2", rawHeaders: shown, whole: () => stream.rstCode === 0 && !stream.aborted, broken });
    });
    stream.on("error", (e) => reject(broken() ?? e));
    stream.on("close", () => reject(broken() ?? Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })));
  });
  return { stream, answer };
}
