import type { ByteSource } from "../platform/types.js";

export function fromStream(body: ReadableStream<Uint8Array> | null): ByteSource {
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

export function toStream(source: ByteSource): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream({
    async pull(to) {
      const part = await source.read();
      if (part) to.enqueue(part as Uint8Array<ArrayBuffer>);
      else to.close();
    },
    cancel: () => source.close(),
  });
}
