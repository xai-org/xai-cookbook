// Feasibility gate, step 1: runs the recipe's own browser capture code (public/capture/) headlessly over
// a folder of clips and saves the raw landmarks of each one as JSON, with how long it took.
//
//   node --experimental-strip-types scripts/feasibility-capture.ts <clips dir> <out dir> [name ...]
import { readdir, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { launchBrowser } from "../src/browser.ts";
import { allowedHost, sendFile, staticPath } from "../src/static.ts";

const [clipsDir, outDir, ...only] = process.argv.slice(2);
if (!clipsDir || !outDir) throw new Error("Usage: feasibility-capture.ts <clips dir> <out dir> [name ...]");
const clips = (await readdir(clipsDir)).filter((name) => /\.(webm|mp4)$/.test(name) && (!only.length || only.some((o) => name.startsWith(o))));
await mkdir(outDir, { recursive: true });

const server = createServer(async (req, res) => {
  if (!allowedHost(req.headers.host, port)) return void res.writeHead(421).end();
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/harness") return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>harness</title>");
  if (url.pathname.startsWith("/clips/")) {
    const name = decodeURIComponent(url.pathname.slice(7));
    if (!clips.includes(name)) return void res.writeHead(404).end();
    return sendFile(req, res, resolve(clipsDir, name));
  }
  const path = staticPath(url.pathname);
  if (path) return sendFile(req, res, path);
  res.writeHead(404).end();
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const port = (server.address() as { port: number }).port;

const browser = await launchBrowser();
for (const name of clips) {
  const page = await browser.newPage();
  page.on("console", (msg) => msg.type() === "error" && console.error(`  [page] ${msg.text()}`));
  await page.goto(`http://127.0.0.1:${port}/harness`);
  const started = Date.now();
  try {
    const capture = await page.evaluate(async (src) => {
      const load = (path: string) => import(path);
      const { capturePose } = await load("/capture/capture.js");
      return capturePose(src, {});
    }, `/clips/${encodeURIComponent(name)}`);
    const seconds = (Date.now() - started) / 1000;
    const found = capture.frames.filter((f: { world: unknown }) => f.world).length;
    console.log(`${name}: ${capture.frames.length} frames at ${capture.fps} fps, pose in ${found}, ${seconds.toFixed(1)} s`);
    await writeFile(join(outDir, name.replace(/\.\w+$/, ".json")), JSON.stringify({ clip: name, seconds, ...capture }));
  } catch (error) {
    console.log(`${name}: FAILED ${error instanceof Error ? error.message : error}`);
  }
  await page.close();
}
await browser.close();
server.close();
