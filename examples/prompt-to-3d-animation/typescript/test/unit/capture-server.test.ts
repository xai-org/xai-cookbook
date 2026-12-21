// Terminal mode's helper server (src/capture.ts) holds the user's own --video and --character for one run.
// It must answer only requests addressed to it on localhost, and its page must run under the same
// Content-Security-Policy as the web app.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { test } from "node:test";
import { startCaptureServer } from "../../src/capture.ts";
import { CSP, IMPORT_MAP_JSON } from "../../src/static.ts";

const video = new URL("../fixtures/jumping-jacks-short.mp4", import.meta.url).pathname;

function get(port: number, path: string, host: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the capture server refuses requests addressed to any other host (DNS rebinding)", async () => {
  const server = await startCaptureServer({ video, character: new Uint8Array([0x67, 0x6c, 0x54, 0x46]) });
  try {
    for (const path of ["/run", "/clip", "/character", "/motion/process.js"]) {
      assert.equal((await get(server.port, path, `rebind.example:${server.port}`)).status, 421, path);
      assert.equal((await get(server.port, path, `127.0.0.1:${server.port + 1}`)).status, 421, `${path} on another port`);
    }
    for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `[::1]:${server.port}`]) {
      assert.equal((await get(server.port, "/clip", host)).status, 200, host);
    }
  } finally {
    server.close();
  }
});

test("the capture page is served with the web app's Content-Security-Policy", async () => {
  const server = await startCaptureServer({ video });
  try {
    const page = await get(server.port, "/run", `127.0.0.1:${server.port}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers["content-security-policy"], CSP);
  } finally {
    server.close();
  }
});

test("the web page's import map is the one the CSP hash allows", async () => {
  const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
  assert.equal(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1], IMPORT_MAP_JSON);
});
