// Records the app running, for the demo video and the screenshots. With no API key it runs against the
// mock API and the fixture clip, so the result is a FIXTURE recording: the page, the capture, the
// retargeting, and the export are real, the plan, the video, and the verdict come from test/mock-grok.ts.
// With XAI_API_KEY set (and no XAI_BASE_URL) it records a real run instead.
//
//   node --experimental-strip-types scripts/record-demo.ts <out dir> ["<move>"]
//
// Writes raw.webm (the whole session), marks.json (when each step happened, for editing it down), and
// screenshot-1-start.png, screenshot-2-capture.png, screenshot-3-result.png.
import { spawn } from "node:child_process";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../src/browser.ts";
import { startMock } from "../test/mock-grok.ts";

const [outArg, moveArg] = process.argv.slice(2);
if (!outArg) throw new Error("Usage: record-demo.ts <out dir> [move]");
const out = resolve(outArg);
await mkdir(out, { recursive: true });
const real = Boolean(process.env.XAI_API_KEY) && !process.env.XAI_BASE_URL;
const move = moveArg ?? (real ? "a victory dance" : "jumping jacks");
const mock = real ? null : await startMock({ video: "full" });
const port = 3900 + Math.floor(Math.random() * 90);
const app = fileURLToPath(new URL("..", import.meta.url));
const server = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(app, "src/server.ts")], {
  cwd: app,
  env: { ...process.env, PORT: String(port), ...(mock && { XAI_API_KEY: "mock-key", XAI_BASE_URL: mock.url, POLL_MS: "1500" }) },
  stdio: ["ignore", "pipe", "inherit"],
});
// A failed recording must not leave the server running (a run it started could still be billed).
process.on("exit", () => server.kill());
await new Promise<void>((done) => server.stdout?.on("data", (c: Buffer) => c.toString().includes("Open http") && done()));

const browser = await launchBrowser();
const marks: Record<string, number> = {};
const t0 = Date.now();
const mark = (name: string) => {
  marks[name] = (Date.now() - t0) / 1000;
  console.log(`${marks[name].toFixed(1)} s  ${name}`);
};

// Screenshots at 1440 px wide, from a separate page so the recording isn't interrupted.
async function screenshot(name: string, prepare?: (page: import("playwright-core").Page) => Promise<void>) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`http://127.0.0.1:${port}/`);
  await prepare?.(page);
  await page.screenshot({ path: join(out, name), timeout: 120_000 });
  await page.close();
}
await screenshot("screenshot-1-start.png");

const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: out, size: { width: 1280, height: 720 } } });
const page = await context.newPage();
// The recording starts with the page, so this mark lines its timeline up with the others.
mark("recording");
await page.goto(`http://127.0.0.1:${port}/`);
// The saved line names a folder on this computer.
await page.addStyleTag({ content: "#saved { filter: blur(6px); }" });
mark("open");
await page.waitForTimeout(2500);
await page.fill("#move", "");
await page.type("#move", move, { delay: 70 });
await page.waitForTimeout(600);
await page.click("#go");
mark("start");
// The plan streams with reasoning; on a busy machine it can take minutes.
await page.waitForSelector(".cell .prompt", { timeout: 10 * 60_000 });
mark("planned");
await page.waitForSelector("text=Find the pose in every frame", { timeout: 20 * 60_000 });
mark("filmed");
let shotTaken = false;
await page.waitForFunction(() => /Frame (\d+)/.test(document.querySelector(".cell.running .status")?.textContent ?? ""), null, { timeout: 10 * 60_000 });
mark("capturing");
// The second screenshot shows the notebook partway through the capture.
const statusText = async () => (await page.textContent(".cell.running .status").catch(() => "")) ?? "";
while (!shotTaken) {
  const m = (await statusText()).match(/Frame (\d+) of (\d+)/);
  if (m && Number(m[1]) > Number(m[2]) * 0.4) {
    await page.screenshot({ path: join(out, "screenshot-2-capture.png"), timeout: 120_000 }).catch(async () => {
      await page.setViewportSize({ width: 1280, height: 720 });
    });
    shotTaken = true;
  } else await page.waitForTimeout(2000);
}
await page.waitForSelector("text=Put the motion on the character", { timeout: 60 * 60_000 });
mark("captured");
await page.waitForSelector("#verdict:not([hidden])", { timeout: 20 * 60_000 });
mark("checked");
await page.waitForSelector("#saved:not([hidden])", { timeout: 10 * 60_000 });
mark("saved");
await page.waitForTimeout(1500);
// The result plays by itself. Watch it, scrub it, and orbit the 3D view.
mark("play");
await page.waitForTimeout(7000);
await page.click("#play");
const scrub = await page.$("#scrub");
const box = await scrub?.boundingBox();
if (box) {
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 0; i <= 30; i++) {
    await page.mouse.move(box.x + 4 + ((box.width - 8) * i) / 30, box.y + box.height / 2);
    await page.waitForTimeout(80);
  }
  await page.mouse.up();
}
mark("scrubbed");
const view = await (await page.$("#three canvas"))?.boundingBox();
await page.click("#play");
if (view) {
  await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
  await page.mouse.down();
  for (let i = 0; i <= 40; i++) {
    await page.mouse.move(view.x + view.width / 2 + Math.sin((i / 40) * Math.PI) * view.width * 0.35, view.y + view.height / 2, { steps: 1 });
    await page.waitForTimeout(60);
  }
  await page.mouse.up();
}
await page.waitForTimeout(4000);
mark("end");
await page.screenshot({ path: join(out, "screenshot-3-result.png"), timeout: 120_000 }).catch(() => {});
await context.close();
const video = (await readdir(out)).find((f) => f.endsWith(".webm") && f !== "raw.webm");
if (video) await rename(join(out, video), join(out, "raw.webm"));
await writeFile(join(out, "marks.json"), JSON.stringify({ fixture: !real, move, marks }, null, 2));
await browser.close();
server.kill();
await mock?.close();
