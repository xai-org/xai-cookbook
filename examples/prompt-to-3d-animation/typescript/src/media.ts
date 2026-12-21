import { type LookupAddress, lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { type IncomingHttpHeaders, type IncomingMessage, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, type LookupFunction, isIP } from "node:net";

// The only URL this app fetches that it didn't write itself is the video URL the API returns. It's fetched
// on the server, so it's checked first: https only, no credentials, and a host that doesn't resolve to this
// machine or a private network, at every redirect and again when the connection is made. The tests run a mock API on localhost, and only that
// origin (XAI_BASE_URL) is let through over http.

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  // IPv4 written inside IPv6: the old compatible form (::7f00:1), NAT64 (64:ff9b::), and 6to4 (2002::).
  ["::", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["2002::", 16],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE.check(address, "ipv4");
  if (family === 6) {
    // An IPv4 address written as IPv6 is checked as IPv4. (BlockList would also match plain IPv4
    // addresses against a ::ffff:0:0/96 rule, so mapped addresses are handled here instead.)
    const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    return mapped ? PRIVATE.check(mapped[1], "ipv4") : PRIVATE.check(address, "ipv6");
  }
  return true;
}

function mockOrigin(): string | undefined {
  try {
    return process.env.XAI_BASE_URL ? new URL(process.env.XAI_BASE_URL).origin : undefined;
  } catch {
    return undefined;
  }
}

// Throws unless `raw` is a URL this server may fetch.
export async function checkMediaUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("The API returned a media URL that isn't a URL.");
  }
  if (url.origin === mockOrigin()) return url;
  if (url.protocol !== "https:") throw new Error("The API returned a media URL that isn't https.");
  if (url.username || url.password) throw new Error("The API returned a media URL with credentials in it.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) throw new Error("The API returned a media URL on a local host.");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new Error("The API returned a media URL on a private network.");
  return url;
}

// What a video file starts with: MP4 and MOV have "ftyp" at byte 4, WebM starts with the EBML header.
export function sniffVideo(bytes: Uint8Array): "mp4" | "webm" | undefined {
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp") return "mp4";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  return undefined;
}

// The address check runs again inside the connection itself: this lookup is what the socket connects
// to, so a name that resolves to a public address for checkMediaUrl() and to 127.0.0.1 a moment later
// (DNS rebinding) is still refused.
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const list = addresses as LookupAddress[];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (!list.length || bad) return callback(new Error("The API returned a media URL on a private network."), "", 0);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

type Answer = { status: number; headers: IncomingHttpHeaders; body: IncomingMessage };

function get(url: URL, signal?: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const mock = url.origin === mockOrigin();
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, { method: "GET", signal, ...(mock ? {} : { lookup: guardedLookup }) }, (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }));
    req.on("error", reject);
    req.end();
  });
}

// Downloads a media file, following up to three redirects, each checked, and stopping at maxBytes. A
// download that takes longer than `timeoutMs` (2 minutes unless set) is stopped with a clear error.
export async function downloadMedia(raw: string, options: { maxBytes: number; type: RegExp; signal?: AbortSignal; timeoutMs?: number }): Promise<Uint8Array> {
  const ms = options.timeoutMs ?? 120_000;
  const timeout = AbortSignal.timeout(ms);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    return await download(raw, { ...options, signal });
  } catch (error) {
    if (timeout.aborted && !options.signal?.aborted) throw new Error(`The video download took longer than ${Math.round(ms / 1000)} s and was stopped. Try again.`);
    throw error;
  }
}

async function download(raw: string, options: { maxBytes: number; type: RegExp; signal: AbortSignal }): Promise<Uint8Array> {
  let url = await checkMediaUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    const response = await get(url, options.signal);
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.location;
      response.body.resume();
      if (!next || hop === 3) throw new Error("The video download redirected too many times.");
      url = await checkMediaUrl(new URL(next, url).toString());
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      response.body.resume();
      throw new Error(`Couldn't download the video: ${response.status}`);
    }
    const declared = Number(response.headers["content-length"] ?? 0);
    if (declared > options.maxBytes) {
      response.body.destroy();
      throw new Error(`The video is larger than ${options.maxBytes / 1024 / 1024} MB.`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > options.maxBytes) {
        response.body.destroy();
        throw new Error(`The video is larger than ${options.maxBytes / 1024 / 1024} MB.`);
      }
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (!sniffVideo(bytes)) throw new Error(options.type.test(response.headers["content-type"] ?? "") ? "The download isn't an MP4 or WebM video." : "The download isn't a video.");
    return new Uint8Array(bytes);
  }
  throw new Error("The video download redirected too many times.");
}
