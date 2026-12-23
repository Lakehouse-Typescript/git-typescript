import type { ByteSource, HttpRequest, HttpResponse, Network } from "./types.js";

export interface FetchNetworkOptions {
  /**
   * Browsers only let pages talk to servers that allow it. A proxy that adds the
   * needed headers can sit in between: a prefix put before the URL, or a function.
   */
  corsProxy?: string | ((url: string) => string);
  fetch?: typeof globalThis.fetch;
  /** Send cookies and stored credentials along. */
  credentials?: RequestCredentials;
}

function sourceOf(body: ReadableStream<Uint8Array> | null): ByteSource {
  const reader = body?.getReader() ?? null;
  return {
    async read() {
      if (!reader) return null;
      const r = await reader.read();
      return r.done ? null : r.value;
    },
    close: () => void reader?.cancel().catch(() => {}),
  };
}

async function collect(body: ByteSource): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for (let c = await body.read(); c; c = await body.read()) {
    parts.push(c);
    n += c.length;
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** HTTP through `fetch`, for browsers, workers and other runtimes without sockets. */
export function fetchNetwork(o: FetchNetworkOptions = {}): Network {
  const send = o.fetch ?? globalThis.fetch.bind(globalThis);
  const through = (url: string): string => {
    if (typeof o.corsProxy === "function") return o.corsProxy(url);
    return o.corsProxy ? `${o.corsProxy.replace(/\/$/, "")}/${url.replace(/^https?:\/\//, "")}` : url;
  };
  return {
    async http(req: HttpRequest): Promise<HttpResponse> {
      // Streaming uploads are not available everywhere, so send the body in one piece.
      const body = req.body === undefined ? undefined : req.body instanceof Uint8Array ? req.body : await collect(req.body);
      const headers = new Headers();
      for (const [k, v] of req.headers) if (!/^(user-agent|accept-encoding|host|content-length|connection)$/i.test(k)) headers.append(k, v);
      const r = await send(through(req.url), {
        method: req.method,
        headers,
        body: body as BodyInit | undefined,
        redirect: req.followRedirects === false ? "manual" : "follow",
        signal: req.signal ?? null,
        ...(o.credentials ? { credentials: o.credentials } : {}),
      });
      return { status: r.status, statusText: r.statusText, url: o.corsProxy ? req.url : r.url || req.url, headers: r.headers, body: sourceOf(r.body as ReadableStream<Uint8Array> | null) };
    },
  };
}
