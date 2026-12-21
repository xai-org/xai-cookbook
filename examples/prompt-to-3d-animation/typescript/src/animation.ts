import { setTimeout as sleep } from "node:timers/promises";
import { Grok, type VideoResponse } from "@grok/sdk";
import { downloadMedia } from "./media.ts";
import { type Verdict, type ShotPlan, PLAN_SCHEMA, VERDICT_SCHEMA, checkPlan, checkVerdict, standard } from "./schemas.ts";

export type { ShotPlan, Verdict } from "./schemas.ts";

// The client is made on first use, so the page and `--help` work before a key is set. XAI_BASE_URL is
// only for the tests, which point it at a local mock of the API.
let grok: Grok | undefined;
function client(): Grok {
  grok ??= new Grok(process.env.XAI_BASE_URL ? { baseURL: process.env.XAI_BASE_URL } : {});
  return grok;
}

export const TEXT_MODEL = "grok-4.7";
export const IMAGE_MODEL = "grok-imagine-image-2.0";
export const VIDEO_MODELS = ["grok-imagine-video-1.5", "grok-imagine-video-1.5-lite"] as const;
export type VideoModel = (typeof VIDEO_MODELS)[number];

// Limits on what one run can ask for, so a run's cost stays bounded.
export const LIMITS = {
  minSeconds: 5,
  maxSeconds: 8,
  resolution: "720p" as const,
  maxMoveLength: 120,
  maxStyleLength: 120,
  // One automatic retry at most, so a run films at most two clips.
  maxRetries: 1,
  videoTimeoutMs: 10 * 60_000,
};
// A verdict below this score, or one that finds swapped limbs or the wrong facing, fails the check.
export const PASS_SCORE = 60;

export type Cost = { step: string; model: string; usd: number; detail?: Record<string, unknown> };
export type Film = { video: Uint8Array; reference?: Uint8Array; requestId: string; seconds: number };
export type FilmMode = "text" | "reference";
export type FilmOptions = { mode?: FilmMode; model?: VideoModel };
export type FilmEvents = {
  // Each cost is reported as soon as it's incurred, so a step that fails later doesn't hide money already spent.
  cost?: (cost: Cost) => void;
  reference?: (image: Uint8Array) => void;
  started?: (requestId: string) => void;
  progress?: (percent: number) => void;
};

export const PLAN_PROMPT = `You plan short videos for motion capture. A pose model will track one person in the video frame by frame and copy the motion onto a 3D character, so the video has to make the body easy to see.

Write the prompt for a video model. It must ask for:
- Exactly one person, with the whole body in frame from the top of the head to the feet the entire time, filling about two thirds of the frame's height, with a little room above the head and below the feet. Nobody is cut off by the frame and nobody leaves it. A small, distant figure is hard to track. If the move leaves the ground or reaches up, like a jump or arms overhead, frame it for the highest point: the head and raised hands stay in frame at the top of the jump, with clear room above them. For a flip or a high jump, the person standing fills only about half of the frame's height, so the feet stay in frame when they pass overhead. Spell a flip out so the video model does a real one: one full turn in the air with the knees tucked, always turning the same way, the hands never touching the floor, landing on both feet where it took off.
- Nobody else, even when the move is usually done with or against someone. Video models like to add an opponent to a punch and a partner to a dance step. For a fight move, say the person is alone, shadowboxing at empty air, with no opponent and no second person anywhere in the frame. For a partner dance, say the person dances the steps alone.
- A static, locked-off shot from about waist height: no pan, tilt, zoom, cut, shake, or slow motion. The view never follows the person, even when they jump. Don't mention a tripod or a camera as things in the scene: the video model can draw them in.
- A plain, empty, evenly lit studio with a light, plain floor and wall, and nothing else in the scene unless the move needs it, like a chair to sit on.
- Fitted clothes in solid colors that contrast with the background and with each other (for example a dark top and light trousers), sleeves and trousers that don't hide the elbows and knees, bare feet or plain shoes.
- The view that shows the move best: front for moves that are mostly side to side, side for moves that go forward and back or flip, three-quarter for everything else. Name the view in the prompt.
- The person starts standing still for a moment, performs the move at a natural speed, and ends standing still. A move that repeats, like a dance or a walk cycle, repeats smoothly instead.
- Photographic realism. No text, logos, music video effects, or motion blur.

Also return:
- name: the move as a short title for the animation clip, like "Backflip" or "Victory dance".
- view: front, three-quarter, or side.
- seconds: how long the video runs, from ${LIMITS.minSeconds} to ${LIMITS.maxSeconds}. Fit the move with a moment of stillness at each end.
- loop: true if the move is meant to repeat in a game, like a walk, run, idle, or dance; false for a one-off like a jump or sitting down.
- key_poses: two to six moments, in order, each with its time in seconds and the pose in a few words.
- declined: if you won't plan this move, for example because it shows killing, graphic violence, or sexual content, one sentence saying why, and leave prompt empty. Otherwise an empty string.
- not_a_person: the capture only works on one human body. If the subject isn't one person moving their own body (an animal, like "a cat jumping"; a vehicle, a robot arm, or an object; a crowd or a couple dancing together), one short sentence saying what it is, and leave prompt empty. A person imitating something, like "crawl like a cat" or "a robot dance", is a person: plan it. Otherwise an empty string.`;

export const JUDGE_PROMPT = `You check motion capture. The image shows moments from a video of a person, each next to the same moment of a 3D mannequin animated from that video and seen from the same camera. In each pair the video is on the left and the mannequin is on the right.

The mannequin's left arm and leg are blue and its right arm and leg are orange. The dark band on its head is its face. Each mannequin is rendered from the video's own camera and neither picture is mirrored, so in a correct capture every limb is on the same side of its picture as the person's matching limb: if the person lifts the arm on the left of the picture, the mannequin lifts the arm on the left of its picture. Compare limbs by where they are in the picture rather than by naming the person's left and right, which is easy to get backwards when someone faces the camera.

Over each mannequin the label says which of its sides is nearer the camera, measured in the 3D scene ("right side nearer" and "left side nearer" for a side view, "facing the camera", "back to the camera", or "at an angle" for a three-quarter view). Use it to tell the person's left from right too, because in a side view you can't tell them apart by color: the limbs on the near side are drawn in front of the body, and the far-side limbs are partly hidden behind it. Compare near with near and far with far. Call limbs swapped only when the mannequin moves the limb on the other side of the picture from the person's (or, in a side view, the near limb where the person moves the far one).

You're judging the capture, not the performance: score how faithfully the mannequin copies what the person in the video does. Don't mark anything down because of how the person performed the move, for example which hand threw a punch or whether the move was done right; the mannequin should copy the video either way. If the video doesn't show the move asked for, say so in the summary, but it doesn't lower the score.

For each body part (head, torso, left_arm, right_arm, left_leg, right_leg), score from 0 to 10 how closely the mannequin matches the person across the moments, and say what's off in a few words.

Then list every problem you see. Use one of these kinds:
- swapped_limbs: the mannequin's left and right are mixed up compared to the person's.
- wrong_facing: the mannequin faces a different way than the person.
- wrong_pose: a limb is bent, raised, or placed differently from the person's.
- jitter: the measured noise is high, or limbs jump between moments.
- sliding_feet: the measured foot slide is high, or a planted foot moves.
- floor: the mannequin floats above or sinks into the floor.
- cropped: in the video frames you can see part of the person outside the picture, so that part can't be captured. Don't infer it from the measured share alone.
- other: anything else.

Give an overall score from 0 to 100. A clip a game developer could use as is scores 80 or more. Below ${PASS_SCORE}, it needs a new video.

If the score is below ${PASS_SCORE}, write retry_prompt: a complete new prompt for the video model that keeps the move but avoids the problems that came from the video, like a cropped body, a moving camera, baggy clothes, or a limb hidden behind the body. Otherwise leave it empty.`;

// Plans the video: the prompt for Grok Imagine, tuned for capture, plus the clip's name, length, view,
// whether it loops, and its key poses. Streams Grok's reasoning while it plans.
export async function planShot(
  move: string,
  options: { style?: string; seconds?: number } = {},
  on: { reasoning?: (text: string) => void; cost?: (cost: Cost) => void } = {},
  signal?: AbortSignal,
): Promise<{ plan: ShotPlan; cost: Cost }> {
  const ask = [
    `The move: ${move}`,
    options.style ? `How it's performed: ${options.style}` : "",
    options.seconds ? `Make the video ${options.seconds} seconds long.` : "",
  ].filter(Boolean);
  const stream = await client().responses.create(
    {
      model: TEXT_MODEL,
      input: [
        { role: "system", content: PLAN_PROMPT },
        { role: "user", content: ask.join("\n") },
      ],
      text: { format: { type: "json_schema", name: "shot_plan", schema: PLAN_SCHEMA } },
      stream: true,
    },
    { signal },
  );
  const response = await stream.on("reasoning", (text) => on.reasoning?.(text)).done();
  // The response is paid for whether or not its plan is usable, so its cost is reported first.
  const cost: Cost = { step: "plan", model: TEXT_MODEL, usd: response.usage.cost_usd ?? 0, detail: tokens(response.usage) };
  on.cost?.(cost);
  // A plan Grok declined to write, or a move that isn't one person's, stops here, before any video is paid for.
  const declined = planRefusal(response.output, safeJson(() => response.toJson()), cost);
  if (declined) throw declined;
  // Model output is checked against the schema before anything uses it: toJson() runs checkPlan().
  const plan = response.toJson(standard(checkPlan));
  if (options.seconds) plan.seconds = Math.min(LIMITS.maxSeconds, Math.max(LIMITS.minSeconds, Math.round(options.seconds)));
  return { plan, cost };
}

// Films the move with Grok Imagine. "text" makes the video from the prompt alone. "reference" first
// draws the performer standing in the start pose with grok-imagine-image-2.0 and animates that picture,
// which can keep the body steadier, for one more image's cost.
export async function filmMove(plan: ShotPlan, options: FilmOptions = {}, on: FilmEvents = {}, signal?: AbortSignal): Promise<Film> {
  const model = options.model ?? VIDEO_MODELS[0];
  let reference: Uint8Array | undefined;
  if (options.mode === "reference") {
    const image = await client().images.generate(
      {
        model: IMAGE_MODEL,
        prompt: `${plan.prompt}\nThis is the first frame: the person stands still, ready to start, the whole body in view from head to feet.`,
        aspect_ratio: "16:9",
        response_format: "b64_json",
      },
      { signal },
    );
    const b64 = image.data[0]?.b64_json;
    if (!b64) throw new Error("Grok Imagine returned no reference image.");
    reference = Buffer.from(b64, "base64");
    on.cost?.({ step: "reference image", model: IMAGE_MODEL, usd: image.usage?.cost_usd ?? 0 });
    on.reference?.(reference);
  }

  let requestId: string;
  try {
    ({ request_id: requestId } = await client().videos.generate(
      {
        model,
        prompt: plan.prompt,
        duration: plan.seconds,
        aspect_ratio: "16:9",
        resolution: LIMITS.resolution,
        ...(reference && { image: new Blob([new Uint8Array(reference)], { type: "image/jpeg" }) }),
      },
      { signal },
    ));
  } catch (error) {
    throw explainRefusal(error);
  }
  on.started?.(requestId);

  const result = await waitForVideo(requestId, on.progress, signal);
  // Whatever the API says this video cost is counted, whether or not it can be used.
  if (result.usage) on.cost?.({ step: "video", model, usd: result.usage.cost_usd ?? 0, detail: { seconds: plan.seconds, resolution: LIMITS.resolution } });
  if (result.status !== "done") {
    const code = result.error?.code;
    const reason = result.error?.message ?? "no reason given";
    if (code === "permission_denied" || code === "invalid_argument") throw new Error(`Grok Imagine wouldn't make this video: ${reason}`);
    throw new Error(`The video ${result.status}: ${reason}`);
  }
  if (!result.video?.url || result.video.respect_moderation === false) {
    throw new Error("Grok Imagine's moderation blocked this video, so there's nothing to download. Try describing the move differently.");
  }
  // The video's URL is temporary, so it's downloaded right away.
  const video = await downloadMedia(result.video.url, { maxBytes: 200 * 1024 * 1024, type: /^video\//, signal });
  return { video, reference, requestId, seconds: result.video.duration ?? plan.seconds };
}

// Asks Grok to compare the video with the animation. `sheet` is the contact sheet: moments of the video
// next to the same moments of the mannequin. The measured numbers cover what still frames can't show.
export async function judgeMotion(
  sheet: Blob,
  move: string,
  measured: { fullBody: number; noiseDegPerSecond: number; footSlideAfterCm: number },
  signal?: AbortSignal,
  on: { cost?: (cost: Cost) => void } = {},
): Promise<{ verdict: Verdict; cost: Cost }> {
  const numbers = [
    `The move asked for: ${move}.`,
    `Measured on the whole clip: the pose model tracked the full body in ${Math.round(measured.fullBody * 100)}% of frames (a lower share means it lost the body, which happens when the body leaves the picture but also when it's upside down or blurred while still in view, so judge cropping only from the video frames),`,
    `frame-to-frame noise in the joint rotations is ${measured.noiseDegPerSecond.toFixed(0)} degrees a second (under 10 is smooth, over 25 is shaky),`,
    `and planted feet slide ${measured.footSlideAfterCm.toFixed(2)} cm a frame (under 0.5 is clean).`,
  ].join(" ");
  const response = await client().responses.create(
    {
      model: TEXT_MODEL,
      input: [
        { role: "system", content: JUDGE_PROMPT },
        {
          role: "user",
          content: [
            { type: "input_image", image: sheet, detail: "high" },
            { type: "input_text", text: numbers },
          ],
        },
      ],
      text: { format: { type: "json_schema", name: "capture_verdict", schema: VERDICT_SCHEMA } },
      // The image and numbers say what to look at, so low effort is enough, and it takes seconds. Medium
      // effort was measured on the same sheets and was no more consistent, and up to ten times the price.
      reasoning: { effort: "low" },
    },
    { signal },
  );
  // Paid for even if the verdict turns out unusable, so the cost is reported before it's checked.
  const cost: Cost = { step: "check", model: TEXT_MODEL, usd: response.usage.cost_usd ?? 0, detail: tokens(response.usage) };
  on.cost?.(cost);
  const verdict = response.toJson(standard(checkVerdict));
  return { verdict, cost };
}

export function passes(verdict: Verdict): boolean {
  return verdict.score >= PASS_SCORE && !verdict.problems.some((p) => p.kind === "swapped_limbs" || p.kind === "wrong_facing");
}

// How many times Grok judges each take. Looking at the same picture twice can disagree: over five looks
// each at good captures, about one in five was far off (18 where the others said 68 to 84, or "swapped limbs"
// where nothing was swapped). The middle of three looks isn't moved by one stray, in either direction, and
// the looks run at once, so they cost about two cents more and little extra time.
export const LOOKS = 3;

// Judges a take several times and keeps the middle verdict. `looks` has every look's score, lowest first.
// A look that errors is left out; if they all do, the check fails with the first error.
export async function checkTake(
  sheet: Blob,
  move: string,
  measured: { fullBody: number; noiseDegPerSecond: number; footSlideAfterCm: number },
  signal?: AbortSignal,
  on: { cost?: (cost: Cost) => void } = {},
): Promise<{ verdict: Verdict; looks: number[] }> {
  const looks = await Promise.allSettled(Array.from({ length: LOOKS }, () => judgeMotion(sheet, move, measured, signal, on)));
  signal?.throwIfAborted();
  const verdicts = looks.flatMap((look) => (look.status === "fulfilled" ? [look.value.verdict] : []));
  if (!verdicts.length) throw (looks[0] as PromiseRejectedResult).reason;
  return { verdict: middleVerdict(verdicts), looks: verdicts.map((v) => v.score).sort((a, b) => a - b) };
}

// The middle of several verdicts on one take, with every one that fails ranked below every one that passes,
// so whether the take passes is a majority vote. Of two, it's the better.
export function middleVerdict(verdicts: Verdict[]): Verdict {
  const ranked = [...verdicts].sort((a, b) => Number(passes(a)) - Number(passes(b)) || a.score - b.score);
  return ranked[Math.floor(ranked.length / 2)];
}

// A new video only helps when the video was the problem: a low score, which is when the judge writes a
// new prompt. Swapped limbs or the wrong facing on an otherwise good take come from the capture, and
// filming again would pay for a video that can't fix them.
export function shouldRefilm(verdict: Verdict): boolean {
  return verdict.score < PASS_SCORE;
}

// The plan for a retry: the judge's prompt when it wrote one, otherwise the old prompt with the framing
// rules repeated. (The judge's problem notes describe the mannequin, so they don't go to the video model.)
// With no verdict, the take couldn't be captured because pose tracking lost the body (see isFramingError).
export function retryPlan(plan: ShotPlan, verdict: Verdict | null): ShotPlan {
  const prompt =
    verdict?.retry_prompt.trim() ||
    `${plan.prompt}\nKeep the whole body in frame from head to feet the entire time, even at the highest point of the move, with clear space around it, and keep every arm and leg in view of the camera. The camera stays locked off and never follows the person.`;
  return { ...plan, prompt: prompt.slice(0, 2000) };
}

// The capture's message when it refuses a clip (public/motion/solve.js), and the one it gave before 2026-12-20.
export const FRAMING_ERROR = /^(?:Pose tracking lost the full body|No full body found) in \d+% of frames/;

// The capture refuses a clip when the whole body isn't tracked in enough frames (public/motion/solve.js).
// On a filmed take that's the video's fault, as when Grok Imagine frames a jump so the head leaves the top
// of the picture, so it gets the one retake a failed check would get, before any check is paid for.
export function isFramingError(error: unknown): boolean {
  return FRAMING_ERROR.test(error instanceof Error ? error.message : String(error));
}

// videos.wait() polls until the video is done but doesn't say how far along it is, so this polls
// videos.get() itself and passes on the percentage the API reports.
async function waitForVideo(requestId: string, progress?: (percent: number) => void, signal?: AbortSignal): Promise<VideoResponse> {
  const deadline = Date.now() + LIMITS.videoTimeoutMs;
  while (Date.now() < deadline) {
    const result = await client().videos.get(requestId, { signal });
    if (result.status !== "pending") return result;
    progress?.(result.progress ?? 0);
    await sleep(Number(process.env.POLL_MS ?? 3000), undefined, { signal });
  }
  throw new Error(`The video wasn't done after ${LIMITS.videoTimeoutMs / 60_000} minutes. Its request ID is ${requestId}.`);
}

// Why a plan stops before filming, in words a user can act on, or null when the plan can go ahead. Grok can
// decline in three ways: a refusal in place of the answer, a plan whose `declined` says why, or (as seen
// live on "stabbing a man to death...") a plan with no video prompt at all, which the schema check would
// otherwise report as "the video prompt is too short". Each says what the plan cost, which is billed.
export function planRefusal(output: unknown, answer: unknown, cost: Cost): PlanStopped | null {
  const spent = `Nothing was filmed; the plan cost $${cost.usd.toFixed(3)}.`;
  const refusal = refusalText(output);
  if (refusal) return new PlanStopped("declined", `Grok declined to plan this move: ${clip(refusal)} ${spent} Try describing a different move.`);
  const value = (typeof answer === "object" && answer !== null ? answer : {}) as Record<string, unknown>;
  const says = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (says(value.declined)) return new PlanStopped("declined", `Grok declined to plan this move: ${clip(says(value.declined))} ${spent} Try describing a different move.`);
  if (says(value.not_a_person)) {
    return new PlanStopped("not a person", `Only one person's motion can be captured, and this isn't that: ${clip(says(value.not_a_person))} ${spent} Describe a person doing it instead, like "a person pouncing like a cat".`);
  }
  // A malformed plan (no prompt field at all) is left to the schema check; an empty or stub prompt is a decline.
  if (answer === undefined || (typeof value.prompt === "string" && value.prompt.trim().length < 20)) {
    return new PlanStopped("declined", `Grok didn't write a video prompt for this move, which usually means it declined it (for example graphic violence). ${spent} Try describing a different move.`);
  }
  return null;
}

// Why a plan stopped: "declined" (Grok won't plan it) or "not a person" (the capture can't follow it).
export class PlanStopped extends Error {
  reason: "declined" | "not a person";
  constructor(reason: "declined" | "not a person", message: string) {
    super(message);
    this.name = "PlanStopped";
    this.reason = reason;
  }
}

function refusalText(output: unknown): string {
  if (!Array.isArray(output)) return "";
  for (const item of output) {
    for (const part of Array.isArray(item?.content) ? item.content : []) {
      if (part?.type === "refusal" && typeof part.refusal === "string" && part.refusal.trim()) return part.refusal.trim();
    }
  }
  return "";
}

function safeJson(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return undefined;
  }
}

function clip(text: string): string {
  const one = text.replace(/\s+/g, " ").slice(0, 300);
  return /[.!?]$/.test(one) ? one : `${one}.`;
}

// A 400 from the video endpoint usually means the prompt was refused. Say so plainly.
function explainRefusal(error: unknown): Error {
  const status = (error as { status?: number }).status;
  const message = error instanceof Error ? error.message : String(error);
  if (status === 400 || status === 422) return new Error(`Grok Imagine wouldn't make this video: ${message}`);
  if (status === 401 || status === 403) return new Error(`The API turned the request down (${status}): ${message}. Check the API key and the account's access and credits.`);
  return error instanceof Error ? error : new Error(message);
}

function tokens(usage: { input_tokens: number; output_tokens: number; output_tokens_details?: { reasoning_tokens: number } }) {
  return { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, reasoning_tokens: usage.output_tokens_details?.reasoning_tokens ?? 0 };
}
