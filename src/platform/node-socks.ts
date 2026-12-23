import type { LookupAddress } from "node:dns";
import * as dns from "node:dns/promises";
import * as net from "node:net";
import { toText } from "../util/bytes.js";
import { HttpError, type HttpProxy } from "./types.js";

const REFUSED = 97;

/** Reads the short answers of a SOCKS proxy byte by byte, so that nothing meant for others is lost. */
function reader(s: net.Socket): (n: number) => Promise<Buffer> {
  return async (n) => {
    for (;;) {
      const b = s.read(n) as Buffer | null;
      if (b) return b;
      if (s.destroyed || s.readableEnded) throw new HttpError("connection to proxy closed", REFUSED);
      await new Promise<void>((resolve) => {
        const go = (): void => {
          s.off("readable", go);
          s.off("close", go);
          resolve();
        };
        s.on("readable", go);
        s.on("close", go);
      });
    }
  };
}

const portBytes = (port: number): number[] => [port >> 8, port & 255];

async function lookup(host: string, family: 0 | 4): Promise<LookupAddress> {
  try {
    return await dns.lookup(host, { family });
  } catch {
    throw new HttpError(`Failed to resolve "${host}" for SOCKS connect.`, REFUSED);
  }
}

/** Have a SOCKS proxy connect us with a server. */
export async function greetSocks(s: net.Socket, proxy: HttpProxy, host: string, port: number, tell: (text: string) => void): Promise<net.Socket> {
  const read = reader(s);
  try {
    if (proxy.kind.startsWith("socks4")) await greet4(s, read, proxy, host, port, tell);
    else await greet5(s, read, proxy, host, port, tell);
    return s;
  } catch (e) {
    s.destroy();
    throw e;
  }
}

type Read = (n: number) => Promise<Buffer>;

async function greet4(s: net.Socket, read: Read, proxy: HttpProxy, host: string, port: number, tell: (text: string) => void): Promise<void> {
  const named = proxy.kind === "socks4a" && net.isIP(host) === 0;
  tell(`SOCKS4${named ? "a" : ""} communication to ${host}:${port}`);
  const ip = named ? "0.0.0.1" : net.isIPv4(host) ? host : (await lookup(host, 4)).address;
  if (!named) tell(`SOCKS4 connect to IPv4 ${ip} (locally resolved)`);
  const user = Buffer.from(toText(proxy.user ?? ""));
  s.write(Buffer.concat([Buffer.from([4, 1, ...portBytes(port), ...ip.split(".").map(Number)]), user, Buffer.from([0]), ...(named ? [Buffer.from(host), Buffer.from([0])] : [])]));
  const a = await read(8);
  if (a[1] === 90) return tell(`SOCKS4${named ? "a" : ""} request granted.`);
  const why = a[1] === 92 ? "request rejected because SOCKS server cannot connect to identd on the client." : a[1] === 93 ? "request rejected because the client program and identd report different user-ids." : "request rejected or failed.";
  throw new HttpError(`Can't complete SOCKS4 connection to ${a[4]}.${a[5]}.${a[6]}.${a[7]}:${a.readUInt16BE(2)}. (${a[1]}), ${why}`, REFUSED);
}

async function greet5(s: net.Socket, read: Read, proxy: HttpProxy, host: string, port: number, tell: (text: string) => void): Promise<void> {
  const login = proxy.user !== undefined;
  s.write(Buffer.from(login ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await read(2);
  if (version !== 5) throw new HttpError("Received invalid version in initial SOCKS5 response.", REFUSED);
  if (method === 2) {
    const user = Buffer.from(toText(proxy.user ?? ""));
    const password = Buffer.from(toText(proxy.password ?? ""));
    s.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]));
    if ((await read(2))[1] !== 0) throw new HttpError("User was rejected by the SOCKS5 server (1 1).", REFUSED);
  } else if (method !== 0) throw new HttpError("No authentication method was acceptable.", REFUSED);
  let name = host;
  if (proxy.kind === "socks5" && net.isIP(host) === 0) name = (await lookup(host, 0)).address;
  s.write(Buffer.concat([Buffer.from([5, 1, 0]), address5(name), Buffer.from(portBytes(port))]));
  const [, status, , kind] = await read(4);
  await read(kind === 1 ? 6 : kind === 4 ? 18 : (await read(1))[0]! + 2);
  if (status !== 0) throw new HttpError(`Can't complete SOCKS5 connection to ${host}. (${status})`, REFUSED);
  tell("SOCKS5 request granted.");
}

function address5(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (net.isIPv6(host)) {
    const [head = "", tail] = host.split("::");
    const words = (t: string): number[] => (t === "" ? [] : t.split(":").map((w) => parseInt(w, 16)));
    const a = words(head);
    const b = tail === undefined ? [] : words(tail);
    const all = [...a, ...new Array<number>(8 - a.length - b.length).fill(0), ...b];
    return Buffer.from([4, ...all.flatMap(portBytes)]);
  }
  const name = Buffer.from(host);
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}
