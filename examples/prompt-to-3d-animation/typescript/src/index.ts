import { parseArgs } from "node:util";
import { ensurePoseModel } from "./model.ts";
import { DEFAULT_MOVE, runMove } from "./pipeline.ts";
import { ENV_FILE, hasApiKey } from "./files.ts";

const USAGE = `Usage: npm start -- "<move>" [options]

Each run is billed to your xAI key: about $0.76 to $1.20 a run, or about $0.20 with --lite.
Only one person's motion works: animals, vehicles and groups don't.

  --style "<how>"        How it's performed, like "exaggerated, cartoonish"
  --seconds <5-8>        Video length
  --reference            Draw the performer first and animate the picture (image-to-video)
  --lite                 Film with grok-imagine-video-1.5-lite, about a fifth of the price
  --retry                If the check fails, film one more take (bills a second video). Off by default
  --video <file>         Capture your own MP4 or WebM instead of filming one
  --character <file>     Also put the motion on your own GLB or VRM humanoid
  --in-place             Remove the travel, so the character moves on the spot
  --loop, --no-loop      Override whether the clip is made to loop
  --demo                 Run the sample move, "${DEFAULT_MOVE}" (billed like any run)

Examples:
  npm start -- "a zombie walk" --lite
  npm start -- "my dance" --video ./my-dance.mp4`;

const OPTIONS = {
  style: { type: "string" },
  seconds: { type: "string" },
  reference: { type: "boolean" },
  lite: { type: "boolean" },
  retry: { type: "boolean" },
  video: { type: "string" },
  character: { type: "string" },
  "in-place": { type: "boolean" },
  loop: { type: "boolean" },
  "no-loop": { type: "boolean" },
  demo: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function parse() {
  try {
    return parseArgs({ allowPositionals: true, options: OPTIONS });
  } catch (error) {
    // parseArgs throws for an unknown flag or a flag missing its value. Say which, without a stack trace.
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    console.error(`${reason.replace(/\. To specify a positional argument.*$/, ".")}\n\n${USAGE}`);
    process.exit(2);
  }
}
const { values, positionals } = parse();
if (values.help) {
  console.log(USAGE);
  process.exit();
}

const seconds = values.seconds === undefined ? undefined : Number(values.seconds);
if (seconds !== undefined && !(Number.isInteger(seconds) && seconds >= 5 && seconds <= 8)) {
  console.error("--seconds has to be a whole number from 5 to 8.");
  process.exit(1);
}
// No move, no run: a bare `npm start` only prints the usage, so it can never bill a video by accident.
const move = positionals.join(" ").trim() || (values.demo ? DEFAULT_MOVE : "");
if (!move) {
  console.log(USAGE);
  process.exit();
}
if (!hasApiKey()) {
  console.error(`No XAI_API_KEY is set. Put it in ${ENV_FILE} as XAI_API_KEY=your-key, or export it, then run again.`);
  process.exit(1);
}
console.log(values.video ? `Capturing ${values.video} as "${move}"` : `Move: ${move}`);

let shown = "";
let spent = 0;
const abort = new AbortController();
process.once("SIGINT", () => {
  console.log("\nStopping. A video that has started still renders and is billed, because the API can't cancel one.");
  abort.abort();
});

try {
  await ensurePoseModel((line) => console.log(line));
  const run = await runMove(
    move,
    {
      style: values.style,
      seconds,
      mode: values.reference ? "reference" : "text",
      model: values.lite ? "grok-imagine-video-1.5-lite" : "grok-imagine-video-1.5",
      video: values.video,
      character: values.character,
      rootMotion: values["in-place"] ? "in-place" : "root",
      loop: values.loop ? true : values["no-loop"] ? false : undefined,
      // A second video only when asked for: --retry.
      retries: values.retry ? 1 : 0,
    },
    {
      step: (step, detail) => console.log(`\n${label(step)}${detail ? ` (${detail})` : ""}`),
      plan: (plan) => {
        console.log(`  "${plan.name}", ${plan.seconds} s, ${plan.view} view${plan.loop ? ", loops" : ""}`);
        console.log(`  ${plan.prompt.replace(/\n/g, "\n  ")}`);
      },
      progress: (step, done, total) => {
        const line = step === "film" ? `  ${done}% rendered` : `  frame ${done} of ${total}`;
        if (line !== shown) process.stdout.write(`\r${(shown = line)}`);
        if (done === total) process.stdout.write("\n");
      },
      verdict: (verdict, take, looks) => {
        console.log(`  Take ${take}: ${verdict.score}/100 (the middle of ${looks.length} looks: ${looks.join(", ")}). ${verdict.summary}`);
        for (const part of verdict.parts) console.log(`    ${part.part.padEnd(9)} ${part.score}/10  ${part.note}`);
        for (const problem of verdict.problems) console.log(`    ! ${problem.kind} (${problem.part}): ${problem.detail}`);
      },
      cost: (cost, total) => {
        spent = total;
        console.log(`  ${cost.step}: $${cost.usd.toFixed(3)} (so far $${total.toFixed(2)})`);
      },
    },
    abort.signal,
  );
  const best = run.takes.find((t) => t.take === run.best);
  console.log(`\nSaved to ${run.dir}/: ${run.files.join(", ")}`);
  if (best) {
    const score = best.verdict ? `${best.verdict.score}/100` : "not checked";
    console.log(`Kept take ${best.take}: ${score}, full body tracked in ${Math.round(best.motion.fullBody * 100)}% of frames, noise ${best.motion.noiseDegPerSecond.toFixed(0)}°/s, foot slide ${best.motion.footSlideAfterCm.toFixed(2)} cm/frame.`);
    if (best.checkError) console.log(`The check couldn't run (${best.checkError}), so the animation is saved unchecked.`);
    else if (!best.passed) console.log(`It didn't pass the check. The problems are listed above and in report.json.${values.retry || values.video ? "" : " With --retry, a failed check films one more take (a second video, billed)."}`);
    if (run.retryError) console.log(`The retry failed (${run.retryError}), so take ${best.take} is kept.`);
    if (run.refilmed) console.log(`Take 1 couldn't be captured (${run.refilmed}), so it was filmed again.`);
  }
  console.log(`Total cost: $${run.totalUsd.toFixed(2)} in ${run.seconds.toFixed(0)} s`);
} catch (error) {
  if (abort.signal.aborted) process.exit(130);
  console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  // Whatever was billed before the failure, so a run that stops early never hides what it cost.
  if (spent > 0) console.error(`Spent: $${spent.toFixed(3)}`);
  process.exit(1);
}

function label(step: string): string {
  return (
    {
      plan: "Planning the shot with Grok",
      film: "Filming with Grok Imagine",
      capture: "Finding the pose in every frame (headless Chromium)",
      solve: "Putting the motion on the character",
      render: "Rendering the frames to compare",
      export: "Writing the GLB and BVH",
      check: "Checking the animation against the video with Grok",
      "check failed": "The check failed",
      "retry failed": "The retry failed",
      refilm: "Pose tracking lost the body in too many frames, so Grok Imagine films one more take",
    }[step] ?? step
  );
}
