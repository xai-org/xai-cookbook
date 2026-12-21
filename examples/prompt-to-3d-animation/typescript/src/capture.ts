import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { launchBrowser } from "./browser.ts";
import { ensurePoseModel } from "./model.ts";
import { CSP, IMPORT_MAP, allowedHost, sendFile, staticPath } from "./static.ts";

// Terminal mode reads the clip in headless Chromium, with the same browser code the page runs
// (public/motion/process.js), so the two can't drift apart. This serves that code and the clip on a
// random local port, runs processClip() in a page, and brings the results back to Node.

export type BrowserResult = {
  capture: { fps: number; width: number; height: number; frames: number; delegate: string; workers: number; msPerFrame: number; seconds: number };
  report: MotionReport;
  exportReport: MotionReport;
  sheet: Uint8Array;
  sheetMoments: number[];
  glb: Uint8Array;
  bvh: string;
};

export type MotionReport = {
  frames: number;
  fps: number;
  seconds: number;
  found: number;
  fullBody: number;
  valid: number;
  turnedFrames: number;
  jitterDegPerSecond: number;
  noiseDegPerSecond: number;
  footSlideBeforeCm: number;
  footSlideAfterCm: number;
  plantedFrames: number;
  floorTilted: boolean;
  scale: number;
  loop: { from: number; to: number } | null;
};

export type ProcessInput = {
  video: string;
  name: string;
  loop: boolean;
  rootMotion: "root" | "in-place";
  character?: string;
  progress?: (step: string, done?: number, total?: number) => void;
  signal?: AbortSignal;
};

// Serves the capture page, the clip, the character, and the recipe's browser code on a random port on
// 127.0.0.1, for the length of one run.
export async function startCaptureServer(files: { video: string; character?: Uint8Array }): Promise<{ port: number; close: () => void }> {
  const { video, character } = files;
  let port = 0;
  const server = createServer(async (req, res) => {
    // Only the headless page this run opens should reach these files, never a site that rebinds a domain to 127.0.0.1.
    if (!allowedHost(req.headers.host, port)) return void res.writeHead(421, { "content-type": "text/plain; charset=utf-8" }).end("This server only answers on localhost.");
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/run") {
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP }).end(`<!doctype html><meta charset="utf-8">${IMPORT_MAP}<title>capture</title>`);
    }
    if (url.pathname === "/clip") return sendFile(req, res, video, video.endsWith(".webm") ? "video/webm" : "video/mp4");
    if (url.pathname === "/character" && character) return void res.writeHead(200, { "content-type": "model/gltf-binary" }).end(character);
    const path = staticPath(url.pathname);
    if (path) return sendFile(req, res, path);
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  port = (server.address() as { port: number }).port;
  return { port, close: () => void server.close() };
}

export async function processInBrowser(input: ProcessInput): Promise<BrowserResult> {
  await ensurePoseModel();
  const character = input.character ? await readFile(input.character) : undefined;
  const server = await startCaptureServer({ video: input.video, character });
  const port = server.port;

  let lastStep = "";
  const browser = await launchBrowser();
  const stop = () => void browser.close();
  input.signal?.addEventListener("abort", stop, { once: true });
  try {
    // A listener added to a signal that's already aborted never fires, so a stop that came while the
    // browser was starting is checked here.
    input.signal?.throwIfAborted();
    const page = await browser.newPage();
    await page.exposeFunction("reportStep", (step: string, done?: number, total?: number) => {
      // processClip reports each step when it starts and again when it's done. Pass each on once.
      if (done === undefined && step === lastStep) return;
      lastStep = step;
      input.progress?.(step, done, total);
    });
    await page.goto(`http://127.0.0.1:${port}/run`);
    const result = await page.evaluate(
      async ({ name, loop, rootMotion, hasCharacter }) => {
        const report = (window as unknown as { reportStep: (step: string, done?: number, total?: number) => void }).reportStep;
        // The page loads this from the server, so the module path is only known in the browser.
        const load = (path: string) => import(path);
        const { processClip, loadCharacter } = await load("/motion/process.js");
        const character = hasCharacter ? await loadCharacter(await (await fetch("/character")).arrayBuffer()) : undefined;
        const out = await processClip({
          videoUrl: "/clip",
          name,
          loop,
          rootMotion,
          character,
          step: (step: string) => report(step),
          progress: (done: number, total: number) => report("capture", done, total),
        });
        const base64 = (bytes: Uint8Array) => {
          let s = "";
          for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(s);
        };
        return {
          capture: out.capture,
          report: out.report,
          exportReport: out.exportReport,
          sheet: base64(new Uint8Array(await out.sheet.arrayBuffer())),
          sheetMoments: out.sheetMoments,
          glb: base64(new Uint8Array(out.glb)),
          bvh: out.bvh,
        };
      },
      { name: input.name, loop: input.loop, rootMotion: input.rootMotion, hasCharacter: Boolean(character) },
    );
    return { ...result, sheet: Buffer.from(result.sheet, "base64"), glb: Buffer.from(result.glb, "base64") };
  } catch (error) {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("Stopped");
    // Errors thrown in the page come back wrapped. Keep the page's own message.
    const message = error instanceof Error ? error.message : String(error);
    const inner = message.match(/(?:Error|CaptureError): ([^\n]+)/);
    throw new Error(inner ? inner[1] : message.split("\n")[0]);
  } finally {
    input.signal?.removeEventListener("abort", stop);
    await browser.close().catch(() => {});
    server.close();
  }
}
