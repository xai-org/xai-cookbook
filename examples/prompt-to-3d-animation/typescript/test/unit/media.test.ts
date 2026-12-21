import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { checkMediaUrl, downloadMedia, guardedLookup, isPrivateAddress, sniffVideo } from "../../src/media.ts";

test("private, loopback, and link-local addresses are recognized", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::1", "not-an-ip"]) assert.ok(isPrivateAddress(a), a);
  for (const a of ["8.8.8.8", "142.250.72.14", "2606:4700:4700::1111"]) assert.ok(!isPrivateAddress(a), a);
});

test("media URLs must be https, without credentials, and not on a private network", async () => {
  delete process.env.XAI_BASE_URL;
  for (const bad of ["http://example.com/v.mp4", "https://user:pw@example.com/v.mp4", "https://localhost/v.mp4", "https://127.0.0.1/v.mp4", "https://[::1]/v.mp4", "https://169.254.169.254/latest", "https://metadata.google.internal/", "file:///etc/passwd", "not a url"]) {
    await assert.rejects(checkMediaUrl(bad), Error, bad);
  }
  assert.equal((await checkMediaUrl("https://8.8.8.8/v.mp4")).hostname, "8.8.8.8");
});

test("video files are recognized by their first bytes", () => {
  assert.equal(sniffVideo(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])), "mp4");
  assert.equal(sniffVideo(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])), "webm");
  assert.equal(sniffVideo(new TextEncoder().encode("<html>hello</html>")), undefined);
});

test("downloads stop at the size cap and refuse non-video bodies and outside redirects", async () => {
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.alloc(2000)]);
  const server = createServer((req, res) => {
    if (req.url === "/video") return void res.writeHead(200, { "content-type": "video/mp4" }).end(mp4);
    if (req.url === "/page") return void res.writeHead(200, { "content-type": "text/html" }).end("<html></html>");
    if (req.url === "/away") return void res.writeHead(302, { location: "http://10.0.0.1/secret" }).end();
    // Sends the headers and a few bytes, then stalls.
    if (req.url === "/stall") return void res.writeHead(200, { "content-type": "video/mp4" }).write(mp4.subarray(0, 100));
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // The tests' mock API origin is the only http origin allowed.
  process.env.XAI_BASE_URL = `${origin}/v1`;
  try {
    assert.equal((await downloadMedia(`${origin}/video`, { maxBytes: 10_000, type: /^video\// })).length, mp4.length);
    await assert.rejects(downloadMedia(`${origin}/video`, { maxBytes: 1000, type: /^video\// }), /larger than/);
    await assert.rejects(downloadMedia(`${origin}/page`, { maxBytes: 10_000, type: /^video\// }), /isn't/);
    await assert.rejects(downloadMedia(`${origin}/away`, { maxBytes: 10_000, type: /^video\// }), /https|private/);
    await assert.rejects(downloadMedia(`${origin}/stall`, { maxBytes: 10_000, type: /^video\//, timeoutMs: 500 }), /took longer than 1 s and was stopped/);
    // Stop still reads as a stop, not as a timeout.
    const stop = new AbortController();
    const stopped = downloadMedia(`${origin}/stall`, { maxBytes: 10_000, type: /^video\//, signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    await assert.rejects(stopped, (error: Error) => !/took longer/.test(error.message));
  } finally {
    delete process.env.XAI_BASE_URL;
    server.closeAllConnections();
    server.close();
  }
});

test("the connection's own lookup refuses a name that resolves to this machine, so DNS rebinding can't slip past the check", async () => {
  const resolveWith = (all: boolean) =>
    new Promise<unknown>((resolve) => guardedLookup("localhost", { all } as never, (error: unknown, address: unknown) => resolve(error ?? address)));
  for (const all of [false, true]) {
    const result = await resolveWith(all);
    assert.ok(result instanceof Error && /private network/.test(result.message), String(result));
  }
});
