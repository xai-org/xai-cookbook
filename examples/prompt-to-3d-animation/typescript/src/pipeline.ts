import { copyFile, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  checkTake,
  type Cost,
  type FilmMode,
  LIMITS,
  type ShotPlan,
  type Verdict,
  type VideoModel,
  filmMove,
  isFramingError,
  passes,
  planShot,
  retryPlan,
  shouldRefilm,
} from "./animation.ts";
import { type BrowserResult, processInBrowser } from "./capture.ts";
import { outputDir, slugify } from "./files.ts";
import { ensurePoseModel } from "./model.ts";
import { sniffVideo } from "./media.ts";

// The terminal version of the whole run: plan, film, capture, check, retry once if the check fails, and
// save everything to output/<move>/. The page runs the same steps, with the capture in the browser.

export const DEFAULT_MOVE = "a victory dance";
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export type RunOptions = {
  style?: string;
  seconds?: number;
  mode?: FilmMode;
  model?: VideoModel;
  // A video of your own to capture instead of filming one. Skips the plan and the filming.
  video?: string;
  loop?: boolean;
  character?: string;
  rootMotion?: "root" | "in-place";
  outputRoot?: string;
  retries?: number;
};

export type RunEvents = {
  step?: (step: string, detail?: string) => void;
  reasoning?: (text: string) => void;
  plan?: (plan: ShotPlan) => void;
  progress?: (step: string, done: number, total: number) => void;
  verdict?: (verdict: Verdict, take: number, looks: number[]) => void;
  cost?: (cost: Cost, total: number) => void;
};

export type Take = {
  take: number;
  prompt: string | null;
  requestId: string | null;
  capture: BrowserResult["capture"];
  motion: BrowserResult["report"];
  verdict: Verdict | null;
  // The score from each of Grok's looks at the take, lowest first. The verdict is the middle one.
  looks: number[];
  checkError: string | null;
  passed: boolean;
  seconds: { film: number; capture: number; check: number };
};

// refilmed: why take 1 was filmed again without being captured (pose tracking lost its body), or null.
export type RunResult = { dir: string; name: string; plan: ShotPlan | null; takes: Take[]; best: number; retryError: string | null; refilmed: string | null; costs: Cost[]; totalUsd: number; files: string[]; seconds: number };

export async function runMove(move: string, options: RunOptions = {}, on: RunEvents = {}, signal?: AbortSignal): Promise<RunResult> {
  const started = Date.now();
  const costs: Cost[] = [];
  const spend = (cost: Cost) => {
    costs.push(cost);
    on.cost?.(cost, total(costs));
  };
  move = move.trim().slice(0, LIMITS.maxMoveLength);
  if (!move) throw new Error("Describe a move, like \"a zombie walk\".");
  // Fetch the pose model before the first paid call, so a failed download never costs a clip.
  await ensurePoseModel();

  let plan: ShotPlan | null = null;
  if (!options.video) {
    on.step?.("plan");
    const planned = await planShot(move, { style: options.style?.slice(0, LIMITS.maxStyleLength), seconds: options.seconds }, { reasoning: on.reasoning, cost: spend }, signal);
    plan = planned.plan;
    on.plan?.(plan);
  } else {
    const { size } = await stat(options.video);
    if (size > MAX_UPLOAD_BYTES) throw new Error(`The video is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
    const head = (await readFile(options.video)).subarray(0, 16);
    if (!sniffVideo(head)) throw new Error("The video has to be an MP4 or WebM file.");
  }

  const name = plan?.name ?? move;
  const loop = options.loop ?? plan?.loop ?? false;
  const dir = await outputDir(options.outputRoot ?? "output", name);
  const slug = slugify(name);
  const retries = Math.min(options.retries ?? LIMITS.maxRetries, LIMITS.maxRetries);
  const takes: (Take & { result: BrowserResult; videoPath: string })[] = [];

  // A failure after a take has been captured never costs the user that take: a failed check still saves
  // the animation, and a failed retry falls back to the take before it. A first take the capture refuses
  // because it lost the body is filmed again, using the same single retry.
  let retryError: string | null = null;
  let refilmed: string | null = null;
  for (let take = 1; take <= 1 + (plan ? retries : 0); take++) {
    try {
      const done = await runTake(take);
      takes.push(done);
      if (done.passed || !plan || take > retries || !done.verdict || !shouldRefilm(done.verdict)) break;
      plan = retryPlan(plan, done.verdict);
      on.plan?.(plan);
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (take === 1 && plan && take <= retries && isFramingError(error)) {
        refilmed = message;
        on.step?.("refilm", message);
        plan = retryPlan(plan, null);
        on.plan?.(plan);
        continue;
      }
      if (!takes.length) throw refilmed ? new Error(`${message} (The first take was refilmed for the same reason: ${refilmed})`) : error;
      retryError = message;
      on.step?.("retry failed", retryError);
      break;
    }
  }

  async function runTake(take: number): Promise<Take & { result: BrowserResult; videoPath: string }> {
    const current = plan;
    const t0 = Date.now();
    let videoPath: string;
    let requestId: string | null = null;
    if (current) {
      on.step?.("film", take > 1 ? `take ${take}` : undefined);
      const film = await filmMove(current, { mode: options.mode, model: options.model }, { cost: spend, progress: (p) => on.progress?.("film", p, 100) }, signal);
      requestId = film.requestId;
      videoPath = join(dir, `take-${take}.mp4`);
      await writeFile(videoPath, film.video);
      if (film.reference) await writeFile(join(dir, `take-${take}-reference.jpg`), film.reference);
    } else {
      videoPath = options.video as string;
    }

    const t1 = Date.now();
    on.step?.("capture", take > 1 ? `take ${take}` : undefined);
    const result = await processInBrowser({
      video: videoPath,
      name,
      loop,
      rootMotion: options.rootMotion ?? "root",
      character: options.character,
      signal,
      progress: (step, done, total) => {
        if (step === "capture" && done !== undefined && total) on.progress?.("capture", done, total);
        else if (step !== "capture") on.step?.(step);
      },
    });

    const t2 = Date.now();
    on.step?.("check", take > 1 ? `take ${take}` : undefined);
    let verdict: Verdict | null = null;
    let checkError: string | null = null;
    let looks: number[] = [];
    try {
      const checked = await checkTake(new Blob([new Uint8Array(result.sheet)], { type: "image/png" }), current?.name ?? move, result.report, signal, { cost: spend });
      verdict = checked.verdict;
      looks = checked.looks;
      on.verdict?.(verdict, take, looks);
    } catch (error) {
      if (signal?.aborted) throw error;
      checkError = error instanceof Error ? error.message : String(error);
      on.step?.("check failed", checkError);
    }
    return {
      take,
      prompt: current?.prompt ?? null,
      requestId,
      capture: result.capture,
      motion: result.report,
      verdict,
      looks,
      checkError,
      passed: verdict ? passes(verdict) : false,
      seconds: { film: (t1 - t0) / 1000, capture: (t2 - t1) / 1000, check: (Date.now() - t2) / 1000 },
      result,
      videoPath,
    };
  }

  // Keep the take Grok scored highest. A take whose check failed counts as the lowest score.
  const score = (t: Take) => t.verdict?.score ?? -1;
  const best = takes.reduce((a, b) => (score(b) > score(a) ? b : a));
  const videoName = `video.${sniffVideo((await readFile(best.videoPath)).subarray(0, 16)) ?? "mp4"}`;
  const files = [`${slug}.glb`, `${slug}.bvh`, videoName, "check.png", "report.json"];
  await writeFile(join(dir, `${slug}.glb`), best.result.glb);
  await writeFile(join(dir, `${slug}.bvh`), best.result.bvh);
  await writeFile(join(dir, "check.png"), best.result.sheet);
  await copyFile(best.videoPath, join(dir, videoName));
  const seconds = (Date.now() - started) / 1000;
  const report = {
    move,
    name,
    style: options.style ?? null,
    settings: {
      mode: options.video ? "uploaded video" : (options.mode ?? "text"),
      videoModel: options.video ? null : (options.model ?? "grok-imagine-video-1.5"),
      resolution: options.video ? null : LIMITS.resolution,
      loop,
      rootMotion: options.rootMotion ?? "root",
      character: options.character ? "your character" : "mannequin",
    },
    plan,
    takes: takes.map(({ result, videoPath, ...take }) => take),
    best: best.take,
    retryError,
    refilmed,
    costs,
    totalUsd: total(costs),
    seconds,
  };
  await writeFile(join(dir, "report.json"), JSON.stringify(report, null, 2));
  return { dir, name, plan, takes: report.takes, best: best.take, retryError, refilmed, costs, totalUsd: report.totalUsd, files, seconds };
}

function total(costs: Cost[]): number {
  return costs.reduce((sum, cost) => sum + cost.usd, 0);
}
