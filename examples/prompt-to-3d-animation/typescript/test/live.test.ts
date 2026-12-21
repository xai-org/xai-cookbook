// Live runs against the real API: `npm run test:live`. Skipped unless XAI_API_KEY is set (and XAI_BASE_URL
// isn't pointing at a mock). Every run's cost is added to a spend file, and no run starts if the worst case
// for it would take the total past the cap, $15 unless LIVE_CAP_USD says otherwise.
//
//   LIVE_MOVES="a jab-cross,a zombie walk"  the moves to run (default: the five sample moves)
//   LIVE_COMPARE=1                         also film each move in reference mode, to compare the two
//   LIVE_MODES=reference                   film only these modes (text, reference), say for moves already
//                                          filmed as text, so the comparison doesn't pay for them twice
//   LIVE_SPEND_FILE=path                   where the running total is kept (default: test-results/live-spend.json)
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { test } from "node:test";

const live = Boolean(process.env.XAI_API_KEY) && !process.env.XAI_BASE_URL;
const CAP = Number(process.env.LIVE_CAP_USD ?? 15);
const SPEND_FILE = process.env.LIVE_SPEND_FILE ?? "test-results/live-spend.json";
// The most one run can cost: a plan, two 8 s takes with reference images at $0.14 a second (the 720p price
// the API billed on 2026-12-19), two checks of three looks.
const WORST_CLIP_USD = 8 * 0.14 + 0.04;
const WORST_RUN_USD = 0.05 + 2 * WORST_CLIP_USD + 2 * 3 * 0.05;
const MOVES = (process.env.LIVE_MOVES ?? "jumping jacks,a victory dance,a zombie walk,a jab-cross,sit down on a chair")
  .split(",")
  .map((m) => m.trim())
  .filter(Boolean);

type Run = { at: string; move: string; mode: string; usd: number; failedAt?: string; error?: string; seconds: number; score: number | null; takes?: number; looks?: number[]; fullBody: number | null; noise: number | null; slide: number | null };
type Spend = { totalUsd: number; runs: Run[] };

async function readSpend(): Promise<Spend> {
  try {
    return JSON.parse(await readFile(SPEND_FILE, "utf8"));
  } catch {
    return { totalUsd: 0, runs: [] };
  }
}

test("live runs on the real API, within the spend cap", { skip: !live && "set XAI_API_KEY to run against the real API", timeout: 4 * 60 * 60_000 }, async () => {
  const { runMove } = await import("../src/pipeline.ts");
  await mkdir(dirname(SPEND_FILE), { recursive: true });
  await mkdir("test-results", { recursive: true });
  const modes = process.env.LIVE_MODES
    ? process.env.LIVE_MODES.split(",").map((m) => m.trim()).filter((m): m is "text" | "reference" => m === "text" || m === "reference")
    : process.env.LIVE_COMPARE
      ? (["text", "reference"] as const)
      : (["text"] as const);
  assert.ok(modes.length > 0, "LIVE_MODES lists text and/or reference");
  const results: Run[] = [];
  outer: for (const move of MOVES) {
    for (const mode of modes) {
      const spend = await readSpend();
      if (spend.totalUsd + WORST_RUN_USD > CAP) {
        console.log(`Stopping: $${spend.totalUsd.toFixed(2)} spent, and another run could take it past the $${CAP} cap.`);
        break outer;
      }
      const started = Date.now();
      // What this run has spent so far, from the API's own cost figures, and the step it is on. A run that
      // fails mid-film may still be billed for the clip, so that case adds a clip's worst case.
      let spent = 0;
      let step = "start";
      const events = { cost: (cost: { usd: number }) => (spent += cost.usd), step: (s: string) => (step = s) };
      let entry: Run;
      try {
        const run = await runMove(move, { mode, outputRoot: "output/live" }, events);
        const best = run.takes.find((t) => t.take === run.best);
        assert.ok(run.files.some((f) => f.endsWith(".glb")));
        assert.ok(run.totalUsd > 0, "the API reports what each call cost");
        entry = { at: new Date().toISOString(), move, mode, usd: run.totalUsd, seconds: run.seconds, score: best?.verdict?.score ?? null, takes: run.takes.length, looks: best?.looks, fullBody: best?.motion.fullBody ?? null, noise: best?.motion.noiseDegPerSecond ?? null, slide: best?.motion.footSlideAfterCm ?? null };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(`${move} (${mode}) failed at ${step}: ${message}`);
        const usd = spent + (step === "film" ? WORST_CLIP_USD : 0);
        entry = { at: new Date().toISOString(), move, mode, usd, failedAt: step, error: message, seconds: (Date.now() - started) / 1000, score: null, fullBody: null, noise: null, slide: null };
      }
      spend.runs.push(entry);
      spend.totalUsd += entry.usd;
      await writeFile(SPEND_FILE, JSON.stringify(spend, null, 2));
      results.push(entry);
      console.log(`${move} (${mode}): $${entry.usd.toFixed(2)}, ${entry.seconds.toFixed(0)} s, score ${entry.score ?? "–"}, ${entry.takes ?? "?"} take(s). Total spent: $${spend.totalUsd.toFixed(2)}`);
    }
  }
  const summary = (values: number[]) => {
    const s = [...values].sort((a, b) => a - b);
    return s.length ? { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1] } : null;
  };
  const finished = results.filter((r) => r.score !== null);
  const report = { runs: results, cost: summary(finished.map((r) => r.usd)), seconds: summary(finished.map((r) => r.seconds)) };
  await writeFile("test-results/live-summary.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ cost: report.cost, seconds: report.seconds }, null, 2));
  assert.ok(finished.length > 0, "at least one live run finished");
});
