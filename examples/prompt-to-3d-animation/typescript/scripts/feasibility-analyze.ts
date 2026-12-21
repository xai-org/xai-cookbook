// Feasibility gate, step 2: runs the motion step (public/motion/solve.js) on each saved capture, with and
// without the filters and foot locking, and prints the table that goes in the ledger.
//
//   node --experimental-strip-types scripts/feasibility-analyze.ts <captures dir> [summary.json]
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { createMannequin } from "../public/motion/mannequin.js";
// @ts-ignore
import { solveMotion } from "../public/motion/solve.js";

const [dir, out] = process.argv.slice(2);
if (!dir) throw new Error("Usage: feasibility-analyze.ts <captures dir> [summary.json]");
const rows = [];
for (const name of (await readdir(dir)).filter((n) => n.endsWith(".json")).sort()) {
  const capture = JSON.parse(await readFile(join(dir, name), "utf8"));
  const row: Record<string, unknown> = { clip: name.replace(/\.json$/, ""), frames: capture.frames.length, fps: capture.fps, captureSeconds: capture.seconds, msPerFrame: capture.msPerFrame };
  try {
    const model = createMannequin();
    const raw = solveMotion(capture, model, { filter: false, lockFeet: false }).report;
    const clean = solveMotion(capture, createMannequin(), {}).report;
    Object.assign(row, {
      found: clean.found,
      fullBody: clean.fullBody,
      valid: clean.valid,
      rawJitter: raw.jitterDegPerSecond,
      rawNoise: raw.noiseDegPerSecond,
      jitter: clean.jitterDegPerSecond,
      noise: clean.noiseDegPerSecond,
      slideBefore: clean.footSlideBeforeCm,
      slideAfter: clean.footSlideAfterCm,
      planted: clean.plantedFrames,
      floorTilted: clean.floorTilted,
      scale: clean.scale,
    });
  } catch (error) {
    row.error = error instanceof Error ? error.message : String(error);
    // A clip that fails the full-body check still says how much of it had a person and a whole body.
    const shares = (error as { shares?: { found: number; fullBody: number } }).shares;
    if (shares) Object.assign(row, shares);
  }
  rows.push(row);
}

const pct = (v: unknown) => (typeof v === "number" ? `${Math.round(v * 100)}%` : "–");
const num = (v: unknown, d = 1) => (typeof v === "number" ? v.toFixed(d) : "–");
console.log("| Clip | Frames | Pose found | Full body | Jitter raw → filtered (°/s) | Noise raw → filtered (°/s) | Foot slide before → after (cm/planted frame) | Planted frames | Note |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const r of rows) {
  console.log(
    `| ${r.clip} | ${r.frames} @ ${r.fps} | ${pct(r.found)} | ${pct(r.fullBody)} | ${num(r.rawJitter, 0)} → ${num(r.jitter, 0)} | ${num(r.rawNoise, 0)} → ${num(r.noise, 0)} | ${num(r.slideBefore, 2)} → ${num(r.slideAfter, 2)} | ${r.planted ?? "–"} | ${r.error ?? ""} |`,
  );
}
if (out) await writeFile(out, JSON.stringify(rows, null, 2));
