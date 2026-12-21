// A small page server for the scripts in this folder: it serves the recipe's browser code the way the web
// app does, plus files from folders the script names, and opens a headless page with the import map.
import { createServer } from "node:http";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright-core";
import { launchBrowser } from "../src/browser.ts";
import { IMPORT_MAP, allowedHost, sendFile, staticPath } from "../src/static.ts";

// Serves each folder in `mounts` under /<name>/, listing its files up front so nothing else is reachable.
export async function openHarness(mounts: Record<string, string>) {
  const files = new Map<string, string>();
  for (const [name, dir] of Object.entries(mounts)) {
    for (const file of await readdir(dir)) files.set(`/${name}/${file}`, resolve(dir, file));
  }
  const server = createServer(async (req, res) => {
    if (!allowedHost(req.headers.host, port)) return void res.writeHead(421).end();
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/harness") {
      return void res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><meta charset="utf-8">${IMPORT_MAP}<body></body>`);
    }
    const mounted = files.get(decodeURIComponent(url.pathname));
    if (mounted) return sendFile(req, res, mounted);
    const path = staticPath(url.pathname);
    if (path) return sendFile(req, res, path);
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  const browser = await launchBrowser();
  const open = async (): Promise<Page> => {
    const page = await browser.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error(`  [page] ${msg.text()}`);
    });
    page.on("pageerror", (error) => console.error(`  [page] ${error.message}`));
    await page.goto(`http://127.0.0.1:${port}/harness`);
    return page;
  };
  return {
    open,
    close: async () => {
      await browser.close();
      server.close();
    },
  };
}
