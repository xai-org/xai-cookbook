// The whole terminal pipeline (src/pipeline.ts) against the mock API, with real capture in headless
// Chromium on the fixture clips. Needs Chromium: npx playwright-core install chromium.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { type Scenario, startMock } from "./mock-grok.ts";

const mock = await startMock({ video: "short" });
process.env.XAI_API_KEY = "mock-key";
process.env.XAI_BASE_URL = mock.url;
process.env.POLL_MS = "20";
// Imported after the environment is set, because the client reads it on first use.
const { runMove } = await import("../src/pipeline.ts");
let root = "";
before(async () => {
  root = await mkdtemp(join(tmpdir(), "p3a-int-"));
});
after(async () => {
  await mock.close();
  await rm(root, { recursive: true, force: true });
});

const requests = (path: string) => mock.state.requests.filter((r) => r.path === path);
async function run(scenario: Scenario, move = "jumping jacks", options = {}) {
  mock.setScenario(scenario);
  return runMove(move, { outputRoot: root, ...options });
}

test("a run plans, films, captures, checks, and saves a GLB, BVH, video, check image, and report", { timeout: 15 * 60_000 }, async () => {
  const result = await run("pass");
  assert.deepEqual(result.files, ["jumping-jacks.glb", "jumping-jacks.bvh", "video.mp4", "check.png", "report.json"]);
  const saved = await readdir(result.dir);
  for (const file of result.files) assert.ok(saved.includes(file), file);

  const gltf = await new GLTFLoader().parseAsync(new Uint8Array(await readFile(join(result.dir, "jumping-jacks.glb"))).buffer, "");
  assert.equal(gltf.animations[0].name, "Jumping jacks");
  assert.ok(gltf.animations[0].duration > 1, `duration ${gltf.animations[0].duration}`);
  assert.ok(gltf.scene.getObjectByName("LeftUpperArm"));
  assert.match(await readFile(join(result.dir, "jumping-jacks.bvh"), "utf8"), /^HIERARCHY\nROOT Hips/);

  const report = JSON.parse(await readFile(join(result.dir, "report.json"), "utf8"));
  assert.equal(report.takes.length, 1);
  assert.equal(report.takes[0].verdict.score, 82);
  assert.ok(report.takes[0].motion.fullBody > 0.6);
  assert.deepEqual(report.costs.map((c: { step: string }) => c.step), ["plan", "video", "check", "check", "check"]);
  assert.deepEqual(report.takes[0].looks, [82, 82, 82]);
  assert.ok(Math.abs(report.totalUsd - report.costs.reduce((s: number, c: { usd: number }) => s + c.usd, 0)) < 1e-9);
  // 6 s at $0.14 a second.
  assert.ok(Math.abs(report.costs[1].usd - 0.84) < 1e-9);

  const [film] = requests("/v1/videos/generations");
  assert.equal(film.body.model, "grok-imagine-video-1.5");
  assert.equal(film.body.duration, 6);
  assert.equal(film.body.resolution, "720p");
  assert.match(film.body.prompt, /locked off on a tripod/);
  const [plan, check] = requests("/v1/responses");
  assert.equal(plan.body.text.format.name, "shot_plan");
  assert.equal(check.body.text.format.name, "capture_verdict");
  assert.match(JSON.stringify(check.body.input), /data:image\/png;base64/);
});

test("a failed check films one more take with the judge's prompt, and keeps the better one", { timeout: 20 * 60_000 }, async () => {
  const result = await run("retry");
  assert.equal(result.takes.length, 2);
  assert.equal(result.takes[0].passed, false);
  assert.equal(result.takes[1].passed, true);
  assert.equal(result.best, 2);
  const films = requests("/v1/videos/generations");
  assert.equal(films.length, 2, "never more than one retry");
  assert.match(films[1].body.prompt, /clear space below his feet/);
  assert.deepEqual(result.takes.map((t) => t.looks), [[45, 45, 45], [82, 82, 82]]);
  assert.deepEqual(result.costs.map((c) => c.step), ["plan", "video", "check", "check", "check", "video", "check", "check", "check"]);
});

test("one stray look doesn't fail a take that the other two pass", { timeout: 15 * 60_000 }, async () => {
  const result = await run("stray-look");
  assert.equal(result.takes.length, 1);
  assert.deepEqual(result.takes[0].looks, [45, 82, 82]);
  assert.equal(result.takes[0].passed, true);
  assert.equal(result.takes[0].verdict?.score, 82);
  assert.equal(requests("/v1/videos/generations").length, 1);
  assert.deepEqual(result.costs.map((c) => c.step), ["plan", "video", "check", "check", "check"]);
});

test("a failed retry still saves the first take", { timeout: 20 * 60_000 }, async () => {
  const result = await run("retry-refused");
  assert.equal(result.takes.length, 1);
  assert.match(result.retryError ?? "", /wouldn't make this video/);
  assert.ok((await readdir(result.dir)).includes("jumping-jacks.glb"));
  const report = JSON.parse(await readFile(join(result.dir, "report.json"), "utf8"));
  assert.match(report.retryError, /wouldn't make this video/);
});

test("a check that errors still saves the animation, unchecked, and doesn't retry", { timeout: 15 * 60_000 }, async () => {
  const result = await run("check-broken");
  assert.equal(result.takes.length, 1);
  assert.equal(result.takes[0].verdict, null);
  assert.match(result.takes[0].checkError ?? "", /overloaded|503/);
  assert.ok((await readdir(result.dir)).includes("jumping-jacks.glb"));
  assert.equal(requests("/v1/videos/generations").length, 1);
});

test("swapped limbs fail the check but don't pay for a new video that couldn't fix them", { timeout: 15 * 60_000 }, async () => {
  const result = await run("swapped");
  assert.equal(result.takes.length, 1);
  assert.equal(result.takes[0].passed, false);
  assert.equal(requests("/v1/responses").filter((r) => r.body.text.format.name === "capture_verdict").length, 3, "three looks at one take");
  assert.equal(requests("/v1/videos/generations").length, 1);
});

test("reference mode draws the performer first and animates the picture", { timeout: 15 * 60_000 }, async () => {
  const result = await run("pass", "jumping jacks", { mode: "reference", model: "grok-imagine-video-1.5-lite" });
  assert.equal(requests("/v1/images/generations").length, 1);
  const [film] = requests("/v1/videos/generations");
  assert.match(film.body.image.url ?? film.body.image, /^data:image\/jpeg;base64,/);
  assert.equal(film.body.model, "grok-imagine-video-1.5-lite");
  // 6 s at $0.03 a second, plus a $0.04 image.
  assert.deepEqual(result.costs.map((c) => [c.step, Math.round(c.usd * 1000) / 1000]).slice(1, 3), [["reference image", 0.04], ["video", 0.18]]);
});

test("your own video skips planning and filming", { timeout: 15 * 60_000 }, async () => {
  const result = await run("pass", "my jumps", { video: new URL("./fixtures/jumping-jacks-short.mp4", import.meta.url).pathname });
  assert.equal(requests("/v1/videos/generations").length, 0);
  assert.equal(requests("/v1/responses").length, 3, "only the check's three looks");
  assert.equal(result.plan, null);
  assert.ok(result.files.includes("my-jumps.glb"));
});

test("a filmed take the capture refuses because the body left the frame is filmed once more, before any check", { timeout: 15 * 60_000 }, async () => {
  const result = await run("framing");
  assert.match(result.refilmed ?? "", /^Pose tracking lost the full body in \d+% of frames/);
  assert.equal(requests("/v1/videos/generations").length, 2);
  // The retake repeats the framing rules; the take that couldn't be captured was never checked.
  assert.match(requests("/v1/videos/generations")[1].body.prompt, /even at the highest point of the move/);
  assert.equal(requests("/v1/responses").filter((r) => r.body.text.format.name === "capture_verdict").length, 3);
  assert.deepEqual(result.takes.map((t) => t.take), [2]);
  assert.equal(result.best, 2);
  assert.ok(result.files.includes("jumping-jacks.glb"));
  const report = JSON.parse(await readFile(join(result.dir, "report.json"), "utf8"));
  assert.match(report.refilmed, /Pose tracking lost the full body/);
  assert.deepEqual(report.costs.map((c: { step: string }) => c.step), ["plan", "video", "video", "check", "check", "check"]);
});

test("a run whose retake also leaves the frame fails with both reasons, and films no third take", { timeout: 15 * 60_000 }, async () => {
  await assert.rejects(run("framing-twice"), /Pose tracking lost the full body.*The first take was refilmed for the same reason: Pose tracking lost the full body/);
  assert.equal(requests("/v1/videos/generations").length, 2);
  assert.equal(requests("/v1/responses").filter((r) => r.body.text.format.name === "capture_verdict").length, 0);
});

test("with retries off, a take that left the frame isn't filmed again", { timeout: 15 * 60_000 }, async () => {
  await assert.rejects(run("framing", "jumping jacks", { retries: 0 }), /^Error: Pose tracking lost the full body/);
  assert.equal(requests("/v1/videos/generations").length, 1);
});

test("a video with nobody in it fails with a clear message, before any check is paid for", { timeout: 15 * 60_000 }, async () => {
  await assert.rejects(run("pass", "empty", { video: new URL("./fixtures/no-person.mp4", import.meta.url).pathname }), /Pose tracking lost the full body in \d+% of frames/);
  assert.equal(requests("/v1/responses").length, 0);
});

test("API failures come back as clear errors", async () => {
  await assert.rejects(run("refuse"), /Grok Imagine wouldn't make this video/);
  // The reference image was billed before the refusal, and it's still counted.
  const costs: number[] = [];
  mock.setScenario("refuse");
  await assert.rejects(runMove("jumping jacks", { outputRoot: root, mode: "reference" }, { cost: (c) => costs.push(c.usd) }), /wouldn't make this video/);
  assert.equal(costs.length, 2, "the plan and the reference image");
  await assert.rejects(run("moderation"), /moderation blocked this video/);
  await assert.rejects(run("failed"), /The video failed: The render failed/);
  await assert.rejects(run("bad-plan"), /doesn't match the schema/);
  // A plan that fails the schema was still paid for, so it's still counted.
  const planCosts: string[] = [];
  mock.setScenario("bad-plan");
  await assert.rejects(runMove("jumping jacks", { outputRoot: root }, { cost: (c) => planCosts.push(c.step) }), /doesn't match the schema/);
  assert.deepEqual(planCosts, ["plan"]);
});

test("a move Grok declines, or one that isn't a person's, stops at the plan with a clear message and its cost", async () => {
  for (const [scenario, expected] of [
    // As seen live: reasoning that says why, then a plan with an empty video prompt.
    ["plan-declined", /^Grok didn't write a video prompt for this move, which usually means it declined it \(for example graphic violence\)\. Nothing was filmed; the plan cost \$0\.0\d\d\./],
    ["plan-refusal", /^Grok declined to plan this move: I can't help plan a video of someone being killed\. Nothing was filmed; the plan cost \$0\.0\d\d\./],
    ["not-a-person", /^Only one person's motion can be captured, and this isn't that: A cat is an animal, not a person\. Nothing was filmed/],
  ] as const) {
    mock.setScenario(scenario);
    const costs: { step: string; usd: number }[] = [];
    await assert.rejects(runMove("a move", { outputRoot: root }, { cost: (c) => costs.push(c) }), (error: Error) => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /schema/);
      assert.equal(error.name, "PlanStopped");
      return true;
    });
    // The plan was billed and is counted; nothing else was asked for.
    assert.deepEqual(costs.map((c) => c.step), ["plan"], scenario);
    assert.ok(costs[0].usd > 0.001, `${scenario} plan cost ${costs[0].usd}`);
    assert.equal(requests("/v1/videos/generations").length, 0, scenario);
  }
});

test("stopping a run aborts it while the video renders", async () => {
  mock.setScenario("slow");
  const abort = new AbortController();
  const pending = runMove("jumping jacks", { outputRoot: root }, { progress: () => abort.abort() }, abort.signal);
  await assert.rejects(pending, (error: Error) => error.name === "AbortError" || /abort/i.test(error.message));
});

test("bad input is turned away before anything is paid for", async () => {
  mock.setScenario("pass");
  await assert.rejects(runMove("   ", { outputRoot: root }), /Describe a move/);
  await assert.rejects(runMove("x", { outputRoot: root, video: new URL("./fixtures/reference.jpg", import.meta.url).pathname }), /MP4 or WebM/);
  assert.equal(mock.state.requests.length, 0);
});
