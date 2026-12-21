// The web app end to end: Playwright drives the page while src/server.ts talks to the mock API. The
// capture, retargeting, and export run in the page, in headless Chromium, on the fixture clips.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright-core";
import { launchBrowser } from "../src/browser.ts";
import { startMock } from "./mock-grok.ts";

const APP = fileURLToPath(new URL("..", import.meta.url));
const mock = await startMock({ video: "short" });
const port = 3300 + Math.floor(Math.random() * 600);
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess;
let browser: Browser;
let work = "";

before(async () => {
  work = await mkdtemp(join(tmpdir(), "p3a-e2e-"));
  // The server saves to output/ under its working folder, so it runs in a scratch folder.
  server = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(APP, "src/server.ts")], {
    cwd: work,
    env: { ...process.env, PORT: String(port), XAI_API_KEY: "mock-key", XAI_BASE_URL: mock.url, POLL_MS: "50" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    server.stdout?.on("data", (chunk: Buffer) => chunk.toString().includes("Open http") && resolve());
    server.once("exit", (code) => reject(new Error(`The server exited with ${code}`)));
  });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  server?.kill();
  await mock.close();
  await rm(work, { recursive: true, force: true });
});

async function open(width = 1400, height = 900): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on("pageerror", (error) => console.error(`[page] ${error.message}`));
  await page.goto(base);
  return page;
}

const cells = (page: Page) =>
  page.$$eval(".cell", (all) => all.map((c) => ({ title: c.querySelector("h3")?.textContent ?? "", status: c.querySelector(".status")?.textContent ?? "", state: c.className, error: c.querySelector(".error")?.textContent ?? "" })));

test("a full run: the steps appear as cells, the player syncs, and the files download and save", { timeout: 20 * 60_000 }, async () => {
  mock.setScenario("pass");
  const page = await open();
  await page.getByRole("button", { name: "a jab-cross" }).click();
  // While the capture reads the clip, the video panel already plays it, and the filming cell says it's done.
  await page.waitForSelector(".cell h3:text-is('Find the pose in every frame')");
  assert.match((await page.getAttribute("#player", "src")) ?? "", /^\/files\/[\w-]+\/take-1\.mp4$/);
  assert.equal(await page.isHidden("#video-empty"), true);
  assert.match((await page.locator(".cell .note").allTextContents()).join(" "), /Filmed 6 seconds of video\./);
  assert.doesNotMatch((await page.locator(".cell .note").allTextContents()).join(" "), /Rendering/);
  await page.waitForSelector("#saved:not([hidden])", { timeout: 18 * 60_000 });
  const steps = await cells(page);
  assert.deepEqual(
    steps.map((c) => c.title),
    ["Plan the shot", "Film the move", "Find the pose in every frame", "Put the motion on the character", "Check it against the video", "Export"],
  );
  assert.ok(steps.every((c) => c.state.includes("done")), JSON.stringify(steps));
  assert.match(await page.textContent("#cost") ?? "", /^\$0\.\d\d so far$/);
  assert.match(await page.textContent("#verdict") ?? "", /82/);
  assert.match((await page.getAttribute("#dl-glb", "href")) ?? "", /^blob:/);
  assert.match((await page.getAttribute("#dl-video", "href")) ?? "", /^\/files\/[\w-]+\/take-1\.mp4$/);
  assert.match((await page.getAttribute("#dl-report", "href")) ?? "", /report\.json$/);
  assert.match(await page.textContent("#saved") ?? "", /Saved the GLB, BVH, video, and report to .*jumping-jacks/);

  // The report the server saved has the page's numbers and the server's costs.
  const report = await (await fetch(`${base}${await page.getAttribute("#dl-report", "href")}`)).json();
  assert.equal(report.takes.length, 1);
  assert.ok(report.motion.motion.fullBody > 0.6);
  assert.deepEqual(report.costs.map((c: { step: string }) => c.step), ["plan", "video", "check", "check", "check"]);

  // The 3D view shows something besides the background, and scrubbing moves the video and the 3D view together.
  const drawn = await page.$eval("#three canvas", (canvas) => {
    const c = document.createElement("canvas");
    c.width = 64;
    c.height = 36;
    const ctx = c.getContext("2d") as CanvasRenderingContext2D;
    ctx.drawImage(canvas as HTMLCanvasElement, 0, 0, 64, 36);
    const data = ctx.getImageData(0, 0, 64, 36).data;
    const colors = new Set<string>();
    for (let i = 0; i < data.length; i += 4) colors.add(`${data[i] >> 4},${data[i + 1] >> 4},${data[i + 2] >> 4}`);
    return colors.size;
  });
  assert.ok(drawn > 5, `the 3D view has ${drawn} colors`);
  await page.$eval("#scrub", (el) => {
    const input = el as HTMLInputElement;
    input.value = "0.5";
    input.dispatchEvent(new Event("input"));
  });
  // The result plays by itself once it's ready, and the button says so.
  assert.equal(await page.textContent("#play"), "Pause");
  assert.equal(await page.$eval("#player", (v) => (v as HTMLVideoElement).paused), false);
  // A loop is cut from the video, and the player shows only that stretch: halfway is halfway through the loop.
  const { loop, fps, seconds } = report.motion.motion;
  assert.ok(loop && loop.to > loop.from, "the plan asks for a loop");
  const length = (loop.to - loop.from) / fps;
  assert.ok(Math.abs(length - seconds) < 0.01);
  await page.waitForFunction((half) => Math.abs((document.getElementById("player") as HTMLVideoElement).currentTime - half) < 0.15, loop.from / fps + length / 2);
  assert.match(await page.textContent("#time") ?? "", new RegExp(`^\\d\\.\\d\\d / ${length.toFixed(2)} s$`));
  // Playing on from there never leaves the loop.
  const times = await page.evaluate(async () => {
    const v = document.getElementById("player") as HTMLVideoElement;
    await v.play();
    const seen: number[] = [];
    for (const until = performance.now() + 4000; performance.now() < until; await new Promise((r) => setTimeout(r, 50))) if (!v.seeking) seen.push(v.currentTime);
    return seen;
  });
  assert.ok(Math.min(...times) > loop.from / fps - 0.1 && Math.max(...times) < loop.to / fps + 0.4, `${Math.min(...times)} to ${Math.max(...times)}, loop ${loop.from / fps} to ${loop.to / fps}`);
  await page.close();
});

test("a failed check shows its problems and films one more take", { timeout: 25 * 60_000 }, async () => {
  mock.setScenario("retry");
  const page = await open();
  await page.click("summary");
  await page.check("#auto-retry");
  await page.fill("#move", "jumping jacks");
  await page.press("#move", "Enter");
  await page.waitForSelector("#saved:not([hidden])", { timeout: 24 * 60_000 });
  const steps = await cells(page);
  const check1 = steps.find((c) => c.title === "Check it against the video");
  assert.ok(check1?.state.includes("failed") && check1.status === "45/100");
  assert.ok(steps.some((c) => c.title === "Film take 2"));
  assert.ok(steps.some((c) => c.title === "Check take 2" && c.status === "82/100"));
  assert.match(await page.textContent(".cell .problems") ?? "", /cropped/);
  // The page shows every look's score.
  assert.match((await page.locator(".cell .note").allTextContents()).join(" "), /looked 3 times and scored it 45, 45 and 45/);
  assert.match(await page.textContent("#verdict") ?? "", /82/);
  await page.close();
});

test("a take whose body left the frame is filmed once more before any check, and the retake is kept", { timeout: 25 * 60_000 }, async () => {
  mock.setScenario("framing");
  const page = await open();
  await page.click("summary");
  await page.check("#auto-retry");
  await page.fill("#move", "jumping jacks");
  await page.press("#move", "Enter");
  await page.waitForSelector("#saved:not([hidden])", { timeout: 24 * 60_000 });
  const steps = await cells(page);
  assert.match(steps.find((c) => c.state.includes("failed"))?.error ?? "", /Pose tracking lost the full body in \d+% of frames/);
  assert.ok(steps.some((c) => c.title === "Film take 2"));
  assert.ok(steps.some((c) => c.title === "Check take 2" && c.status === "82/100"));
  assert.match((await page.locator(".cell .note, .note").allTextContents()).join(" "), /lost the body in too many frames, so Grok Imagine films one more take/);
  const videos = mock.state.requests.filter((r) => r.path === "/v1/videos/generations");
  assert.equal(videos.length, 2);
  assert.match(videos[1].body.prompt, /even at the highest point of the move/);
  assert.equal(mock.state.requests.filter((r) => r.body?.text?.format?.name === "capture_verdict").length, 3, "only take 2 was checked");
  await page.close();
});

test("the retry is off until asked for, says what it would cost, and a failed check then films nothing more", { timeout: 15 * 60_000 }, async () => {
  mock.setScenario("retry");
  const page = await open();
  await page.click("summary");
  assert.equal(await page.isChecked("#auto-retry"), false);
  assert.equal(await page.textContent("#retry-cost"), "(films a second video: $0.70 to $1.12 more)");
  await page.selectOption("#model", "grok-imagine-video-1.5-lite");
  await page.selectOption("#seconds", "5");
  assert.equal(await page.textContent("#retry-cost"), "(films a second video: about $0.15 more)");
  await page.selectOption("#model", "grok-imagine-video-1.5");
  await page.selectOption("#seconds", "");
  await page.fill("#move", "jumping jacks");
  await page.press("#move", "Enter");
  await page.waitForSelector("#saved:not([hidden])", { timeout: 14 * 60_000 });
  const steps = await cells(page);
  assert.ok(steps.some((c) => c.title === "Check it against the video" && c.status === "45/100"));
  assert.ok(!steps.some((c) => c.title === "Film take 2"), JSON.stringify(steps));
  assert.equal(mock.state.requests.filter((r) => r.path === "/v1/videos/generations").length, 1, "one video only");
  await page.close();
});

test("a move Grok declines says so, films nothing, and shows what the plan cost", async () => {
  mock.setScenario("plan-declined");
  const page = await open();
  await page.fill("#move", "stabbing a man to death with a knife");
  await page.press("#move", "Enter");
  await page.waitForSelector(".cell.failed .error");
  const failed = (await cells(page)).find((c) => c.state.includes("failed"));
  assert.equal(failed?.title, "Plan the shot");
  assert.match(failed?.error ?? "", /^Grok didn't write a video prompt for this move, which usually means it declined it .*Nothing was filmed; the plan cost \$0\.0\d\d\./);
  assert.doesNotMatch(failed?.error ?? "", /schema/);
  assert.match(await page.textContent("#cost") ?? "", /^\$0\.0\d\d so far$/);
  assert.equal(mock.state.requests.filter((r) => r.path === "/v1/videos/generations").length, 0);

  // An animal is caught at the plan too, before any video.
  mock.setScenario("not-a-person");
  await page.fill("#move", "a cat jumping");
  await page.press("#move", "Enter");
  await page.waitForSelector(".cell.failed .error");
  assert.match((await cells(page)).find((c) => c.state.includes("failed"))?.error ?? "", /^Only one person's motion can be captured, and this isn't that: A cat is an animal/);
  assert.equal(mock.state.requests.filter((r) => r.path === "/v1/videos/generations").length, 0);
  await page.close();
});

test("Stop cancels a run while the video renders", async () => {
  mock.setScenario("slow");
  const page = await open();
  await page.click("#go");
  await page.waitForSelector(".cell .bar");
  assert.equal(await page.textContent("#go"), "Stop");
  // Stop works even with the move field cleared, which would fail the form's validation.
  await page.fill("#move", "");
  await page.click("#go");
  await page.waitForSelector("text=Stopped. A video that had started still renders");
  assert.equal(await page.textContent("#go"), "Animate");
  const polls = mock.state.requests.length;
  await page.waitForTimeout(500);
  assert.equal(mock.state.requests.length, polls, "no more requests after Stop");
  await page.close();
});

test("an API refusal shows in the cell where it happened", async () => {
  mock.setScenario("refuse");
  const page = await open();
  await page.click("#go");
  await page.waitForSelector(".cell.failed .error");
  const failed = (await cells(page)).find((c) => c.state.includes("failed"));
  assert.equal(failed?.title, "Film the move");
  assert.match(failed?.error ?? "", /Grok Imagine wouldn't make this video/);
  await page.close();
});

test("your own video with nobody in it fails at the capture with a clear message", { timeout: 10 * 60_000 }, async () => {
  mock.setScenario("pass");
  const page = await open();
  await page.click("summary");
  await page.setInputFiles("#video", fileURLToPath(new URL("./fixtures/no-person.mp4", import.meta.url)));
  assert.equal(await page.textContent("#go"), "Capture video");
  await page.click("#go");
  await page.waitForSelector(".cell.failed .error", { timeout: 9 * 60_000 });
  const failed = (await cells(page)).find((c) => c.state.includes("failed"));
  assert.match(failed?.error ?? "", /Pose tracking lost the full body in \d+% of frames/);
  await page.close();
});

test("every control has a name, text meets AA contrast, the keyboard works, and it fits 400 px", async () => {
  const page = await open(400, 800);
  // No sideways scrolling on a phone.
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 400), "fits 400 px");
  await page.click("summary");
  const unnamed = await page.$$eval("input, select, button, a[href], canvas[tabindex]", (els) =>
    els
      .filter((el) => (el as HTMLElement).offsetParent !== null || el.id === "video" || el.id === "character")
      .filter((el) => {
        const label = el.id && document.querySelector(`label[for="${el.id}"]`);
        const wrapped = el.closest("label");
        return !(el.getAttribute("aria-label") || label || wrapped || (el.textContent ?? "").trim());
      })
      .map((el) => el.outerHTML.slice(0, 80)),
  );
  assert.deepEqual(unnamed, []);
  // WCAG AA: 4.5:1 for body text, against the color behind it.
  const low = await page.evaluate(() => {
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const background = (el: Element | null): number[] => {
      for (; el; el = el.parentElement) {
        const c = parse(getComputedStyle(el).backgroundColor);
        if (c.length === 3 || (c.length === 4 && c[3] > 0.5)) return c.slice(0, 3);
      }
      return [255, 255, 255];
    };
    const out: string[] = [];
    for (const el of document.querySelectorAll("p, span, label, button, summary, h1, h2, a, .label")) {
      if (!(el as HTMLElement).offsetParent || !(el.textContent ?? "").trim()) continue;
      const style = getComputedStyle(el);
      const [r, g, b, a = 1] = parse(style.color);
      const bg = background(el);
      const fg = [r, g, b].map((v, i) => v * a + bg[i] * (1 - a));
      const [l1, l2] = [lum(fg), lum(bg)].sort((x, y) => y - x);
      const ratio = (l1 + 0.05) / (l2 + 0.05);
      if (ratio < 4.5) out.push(`${el.tagName}.${el.className} "${(el.textContent ?? "").trim().slice(0, 30)}" ${ratio.toFixed(2)}`);
    }
    return out;
  });
  assert.deepEqual(low, []);
  // From the top of the page, Tab reaches the move field, then Animate, and Enter in the field starts a run.
  await page.reload();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "move");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "go");
  mock.setScenario("slow");
  await page.focus("#move");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".cell");
  await page.keyboard.press("Tab");
  await page.click("#go");
  await page.close();
});

// Status code for a request with chosen headers (fetch won't let a script set Host).
function status(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

// The token the server writes into its page, which its API steps require.
async function token(): Promise<string> {
  const page = await (await fetch(`${base}/`)).text();
  return page.match(/<meta name="api-token" content="([\w-]+)">/)?.[1] ?? "";
}

test("other sites can't start a paid run: wrong Host, cross-site requests, and requests without the page's token are refused", async () => {
  mock.setScenario("pass");
  const before = mock.state.requests.length;
  const t = await token();
  assert.match(t, /^[0-9a-f-]{36}$/);
  // A browser that doesn't send Sec-Fetch-Site still can't get in without the token.
  assert.equal(await status("/api/run?move=x", { host: `localhost:${port}` }), 403);
  assert.equal(await status("/api/run?move=x&token=wrong", { host: `localhost:${port}` }), 403);
  assert.equal(await status(`/api/run?move=x&token=${t}`, { host: `evil.example:${port}` }), 421);
  assert.equal(await status("/api/run?move=x", { host: `evil.example:${port}` }), 421);
  assert.equal(await status("/", { host: `rebind.example:${port}` }), 421);
  assert.equal(await status("/api/run?move=x", { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site" }), 403);
  assert.equal(await status("/api/check?run=x&take=1", { host: `localhost:${port}`, "sec-fetch-site": "same-site" }), 403);
  assert.equal(await status("/", { host: `localhost:${port}`, "sec-fetch-site": "cross-site" }), 200, "the page itself can be opened from a link");
  assert.equal(mock.state.requests.length, before, "nothing reached the API");
});

test("the server refuses bad input and serves only its own files", async () => {
  const h = { host: `127.0.0.1:${port}` };
  const t = await token();
  assert.equal(await status(`/api/run?move=${"x".repeat(200)}&token=${t}`, h), 400);
  assert.equal(await status(`/api/run?move=x&seconds=30&token=${t}`, h), 400);
  assert.equal(await status(`/api/retry?run=nope&token=${t}`, h), 404);
  // A framing retry has to carry the capture's own message.
  assert.equal(await status(`/api/retry?run=nope&framing=please&token=${t}`, h), 400);
  assert.equal(await status(`/api/save?run=nope&kind=glb&token=${t}`, h), 404);
  assert.equal(await status("/files/../../package.json", h), 404);
  assert.equal(await status("/%2e%2e/src/server.ts", h), 404);
  assert.equal(await status("/vendor/three/package.json", h), 404);
  const upload = await fetch(`${base}/api/upload?move=x&token=${t}`, { method: "POST", body: "<html>not a video</html>" });
  assert.equal(upload.status, 415);
});
