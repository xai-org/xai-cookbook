// The whole motion step in one call: landmarks in, an animation for the character out, with the numbers
// that say how clean it is. The page, terminal mode (through headless Chromium), and the tests all run it.
import { extractRootMotion, jitter, lockFeet, loopMotion } from "./cleanup.js";
import { TRACK_DEFAULTS, prepareTrack } from "./landmarks.js";
import { findStage, retarget } from "./retarget.js";
import { describeRig, resetPose } from "./rig.js";

/** Below this share of frames with the full body tracked, the capture is reported as failed. */
export const MIN_FULL_BODY = 0.6;

/**
 * @typedef {import("../capture/capture.js").Capture} Capture
 * @typedef {{
 *   loop?: boolean, loopWindow?: { from: number, to: number } | null, rootMotion?: "root" | "in-place", filter?: boolean, lockFeet?: boolean,
 *   rig?: import("./rig.js").Rig, vrmHumanBones?: Record<string, import("three").Object3D>,
 *   track?: Partial<typeof TRACK_DEFAULTS>,
 * }} SolveOptions
 *   loop: find the best loop and blend it. rootMotion: where the travel goes (see extractRootMotion).
 *   filter: false turns the smoothing off, to measure what they do. lockFeet: false skips foot locking.
 *
 * @typedef {{
 *   frames: number, fps: number, seconds: number,
 *   found: number, fullBody: number, valid: number, turnedFrames: number,
 *   jitterDegPerSecond: number, noiseDegPerSecond: number,
 *   footSlideBeforeCm: number, footSlideAfterCm: number, plantedFrames: number,
 *   floorTilted: boolean, scale: number, loop: { from: number, to: number } | null,
 * }} MotionReport
 *   found, fullBody, valid: shares of frames, from 0 to 1. turnedFrames: frames the pose model had back to
 *   front, which were turned round (see fixTurns).
 */

/**
 * @param {Capture} capture
 * @param {import("three").Object3D} model  A rigged humanoid, in its rest pose.
 * @param {SolveOptions} [options]
 */
export function solveMotion(capture, model, options = {}) {
  const trackSettings = { ...options.track };
  if (options.filter === false) {
    const off = { minCutoff: 1e6, beta: 0, dCutoff: 1 };
    Object.assign(trackSettings, { jointSeconds: 0, depthSeconds: 0, screen: off, depth: off });
  }
  const track = prepareTrack(capture, trackSettings);
  const share = (/** @type {boolean[]} */ flags) => (track.n ? flags.filter(Boolean).length / track.n : 0);
  const fullBody = share(track.fullBody);
  if (fullBody < MIN_FULL_BODY) {
    const missing = Math.round((1 - fullBody) * 100);
    // The share says what the pose model found, not why: a body that leaves the picture and one the model
    // loses while it's still in view (upside down in a flip, blurred, or hidden) look the same here.
    throw new CaptureError(`Pose tracking lost the full body in ${missing}% of frames: part of the body left the picture, or the pose model couldn't follow it (as in a flip). The whole body, head to feet, has to stay in view and upright enough to track.`, { fullBody, found: share(track.found) });
  }
  const rig = options.rig ?? describeRig(model, { vrmHumanBones: options.vrmHumanBones });
  resetPose(rig);
  const stage = findStage(track);
  let motion = retarget(track, rig, stage);
  const lock = options.lockFeet === false ? null : lockFeet(motion, rig, model);
  /** @type {{ from: number, to: number } | null} */
  let loop = null;
  if (options.loop) {
    const looped = loopMotion(motion, rig, options.loopWindow ?? undefined);
    motion = looped.motion;
    loop = Number.isNaN(looped.error) ? null : { from: looped.from, to: looped.to };
  }
  const root = extractRootMotion(motion, rig, options.rootMotion ?? "root");
  resetPose(rig);
  const shake = jitter(motion);
  /** @type {MotionReport} */
  const report = {
    frames: track.n,
    fps: track.fps,
    // A looped clip ends on its first frame again, so it lasts one frame less than it has frames.
    seconds: (loop ? loop.to - loop.from : motion.n) / motion.fps,
    found: share(track.found),
    fullBody,
    valid: share(track.valid),
    turnedFrames: track.turned ?? 0,
    jitterDegPerSecond: shake.degPerSecond,
    noiseDegPerSecond: shake.noiseDegPerSecond,
    footSlideBeforeCm: lock?.before.cmPerFrame ?? 0,
    footSlideAfterCm: lock?.after.cmPerFrame ?? 0,
    plantedFrames: lock?.after.plantedFrames ?? 0,
    floorTilted: stage.rotation.w < 0.99999,
    scale: motion.scale,
    loop,
  };
  return { track, stage, rig, motion, root, report };
}

/**
 * The motion every output needs, solved from one capture: `judged` on the mannequin with root motion, which
 * lines up with the video for the check; `exported`, what the GLB gets, on the user's character if there is
 * one, with the travel as asked; and `bvh`, the mannequin's skeleton with the same travel setting, which is
 * what the BVH is written from (it needs the mannequin's zero rest rotations). With root motion and no
 * character of the user's, all three are the same solve.
 * @param {Capture} capture @param {import("three").Object3D} mannequin
 * @param {{ loop: boolean, rootMotion?: "root" | "in-place", character?: { model: import("three").Object3D, vrmHumanBones?: Record<string, import("three").Object3D>, rig?: import("./rig.js").Rig } }} options
 */
export function solveOutputs(capture, mannequin, options) {
  const { loop, character } = options;
  const rootMotion = options.rootMotion ?? "root";
  const judged = solveMotion(capture, mannequin, { loop, rootMotion: "root" });
  const loopWindow = judged.report.loop;
  const bvh = rootMotion === "root" ? judged : solveMotion(capture, mannequin, { loop, loopWindow, rootMotion });
  const exported = character ? solveMotion(capture, character.model, { loop, loopWindow, rootMotion, vrmHumanBones: character.vrmHumanBones, rig: character.rig }) : bvh;
  return { judged, exported, bvh };
}

/** A capture that didn't find enough of a body to animate. */
export class CaptureError extends Error {
  /** @param {string} message @param {{ fullBody: number, found: number }} shares */
  constructor(message, shares) {
    super(message);
    this.name = "CaptureError";
    this.shares = shares;
  }
}
