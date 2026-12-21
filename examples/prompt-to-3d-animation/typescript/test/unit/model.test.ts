import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { download } from "../../src/model.ts";

const FILE = randomBytes(256 * 1024);
const FAST = { stallMs: 500, totalMs: 10_000, maxBytes: 1024 * 1024 };

// A server that behaves badly in a chosen way on the first request, then serves Range requests properly.
async function serve(firstRequest: "drop" | "stall" | "ok"): Promise<{ url: string; ranges: (string | undefined)[]; server: Server }> {
  const ranges: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    ranges.push(req.headers.range);
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    const start = match ? Number(match[1]) : 0;
    res.writeHead(match ? 206 : 200, { "content-length": FILE.length - start, "accept-ranges": "bytes" });
    if (ranges.length === 1 && firstRequest !== "ok") {
      res.write(FILE.subarray(0, 100_000));
      // "drop" closes the socket mid-body, like the server hanging up; "stall" just stops sending.
      if (firstRequest === "drop") setTimeout(() => res.socket?.destroy(), 50);
      return;
    }
    res.end(FILE.subarray(start));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/model.task`, ranges, server };
}

test("the model download resumes with a Range request after the connection drops", async () => {
  const { url, ranges, server } = await serve("drop");
  const lines: string[] = [];
  try {
    const bytes = await download(url, (line) => lines.push(line), FAST);
    assert.ok(bytes.equals(FILE));
    assert.deepEqual(ranges, [undefined, "bytes=100000-"]);
    assert.match(lines.join("\n"), /resuming/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the model download resumes after a stall instead of waiting forever", async () => {
  const { url, ranges, server } = await serve("stall");
  try {
    const bytes = await download(url, () => {}, FAST);
    assert.ok(bytes.equals(FILE));
    assert.equal(ranges.length, 2);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the model download refuses a file larger than expected", async () => {
  const { url, server } = await serve("ok");
  try {
    await assert.rejects(download(url, () => {}, { ...FAST, maxBytes: 1000 }), /larger than expected/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
