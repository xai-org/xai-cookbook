import assert from "node:assert/strict";
import { test } from "node:test";
import { Quaternion, Vector3 } from "three";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { findContacts, footSlide, jitter, lockFeet, loopMotion, solePoints, trackFeet } from "../../public/motion/cleanup.js";
// @ts-ignore
import { LANDMARK as L, evenShoulders, fixTurns, prepareTrack, wholeBodyInFrame } from "../../public/motion/landmarks.js";
// @ts-ignore
import { createMannequin } from "../../public/motion/mannequin.js";
// @ts-ignore
import { applyFrame, retarget } from "../../public/motion/retarget.js";
// @ts-ignore
import { describeRig } from "../../public/motion/rig.js";
// @ts-ignore
import { CaptureError, solveMotion, solveOutputs } from "../../public/motion/solve.js";
// @ts-ignore
import { toBVH } from "../../public/motion/export.js";
import { LEVEL, landmarks, pose, trackFrom } from "./pose-helpers.ts";

// What MediaPipe would report for a world-space pose seen by a pinhole camera at the origin looking down
// -z with the given vertical field of view: image landmarks from 0 to 1, and world landmarks around the
// hips with x right, y down, z away from the camera.
function project(points: Vector3[], vfov: number, aspect: number) {
  const f = 0.5 / Math.tan(((vfov / 2) * Math.PI) / 180);
  const hip = points[L.leftHip].clone().add(points[L.rightHip]).multiplyScalar(0.5);
  return {
    image: points.map((p) => [0.5 + (f * p.x) / -p.z / aspect, 0.5 - (f * p.y) / -p.z, 0, 0.99]),
    world: points.map((p) => [p.x - hip.x, -(p.y - hip.y), -(p.z - hip.z), 0.99]),
  };
}

function captureOf(frames: Vector3[][], fps = 30) {
  return { fps, width: 1280, height: 720, duration: frames.length / fps, frames: frames.map((points, i) => ({ t: i / fps, ...project(points, 40, 16 / 9) })) };
}

test("prepareTrack() finds the hips' distance from the camera from the body's size", () => {
  const body = createMannequin();
  pose(body, {});
  const frames = [3, 3.5, 4, 4.5, 5].flatMap((d) => Array.from({ length: 6 }, () => landmarks(body).map((p) => p.clone().add(new Vector3(0.4, -1.1, -d)))));
  const track = prepareTrack(captureOf(frames), { depth: { minCutoff: 1e6, beta: 0, dCutoff: 1 }, screen: { minCutoff: 1e6, beta: 0, dCutoff: 1 }, joints: { minCutoff: 1e6, beta: 0, dCutoff: 1 } });
  for (const i of [0, 12, 29]) {
    const truth = frames[i][L.leftHip].clone().add(frames[i][L.rightHip]).multiplyScalar(0.5);
    assert.ok(track.root[i].distanceTo(truth) < 0.02, `frame ${i}: ${track.root[i].toArray()} vs ${truth.toArray()}`);
  }
  // World landmarks come out with y up and z toward the camera.
  assert.ok(track.joints[0][L.nose].y > 0.5 && track.joints[0][L.nose].z > 0);
  assert.ok(track.fullBody.every(Boolean));
});

test("frames with no body are counted, and a mostly empty clip fails with a clear message", () => {
  const body = createMannequin();
  pose(body, {});
  const frames = Array.from({ length: 30 }, () => landmarks(body).map((p) => p.clone().add(new Vector3(0, -1, -4))));
  const capture = captureOf(frames);
  capture.frames.forEach((frame, i) => {
    if (i % 5 !== 0) Object.assign(frame, { image: null, world: null });
  });
  assert.throws(() => solveMotion(capture, createMannequin(), {}), (error: Error) => error instanceof CaptureError && /Pose tracking lost the full body in 80% of frames/.test(error.message));
});

// A walk-like motion: the left foot planted while the body drifts, so it slides unless locked.
function slidingMotion() {
  const body = createMannequin();
  const frames: Vector3[][] = [];
  for (let i = 0; i < 40; i++) {
    pose(body, { LeftUpperLeg: [-10, 0, 0], RightUpperLeg: [10, 0, 0], RightLowerLeg: [20, 0, 0] }, new Vector3(0, 0.93, 0));
    frames.push(landmarks(body).map((p) => p.clone().add(new Vector3(i * 0.004, 0, 0))));
  }
  const model = createMannequin();
  const rig = describeRig(model);
  return { motion: retarget(trackFrom(frames), rig, LEVEL), rig, model };
}

test("a side view's hidden far leg still counts as a whole body; a body cut off by the frame doesn't", () => {
  // Every joint clearly visible, in the middle of the picture.
  const body = () => Array.from({ length: 33 }, (_, j) => [0.4 + (j % 2) * 0.05, 0.1 + j * 0.025, 0, 0.99]);
  assert.ok(wholeBodyInFrame(body()));
  // Side view: the far knee and ankle are behind the near leg, placed by the model with low visibility.
  const side = body();
  side[L.rightKnee][3] = 0.1;
  side[L.rightAnkle][3] = 0.15;
  assert.ok(wholeBodyInFrame(side), "one leg hidden behind the other");
  // A pale leg against a pale wall, in full view: the model places the near knee right but isn't sure of it.
  const pale = body();
  pale[L.leftKnee][3] = 0.4;
  pale[L.rightKnee][3] = 0.1;
  assert.ok(wholeBodyInFrame(pale), "knees with little contrast");
  // Both ankles hidden is not a side view, it's a body whose feet can't be seen.
  const noFeet = body();
  noFeet[L.leftAnkle][3] = 0.2;
  noFeet[L.rightAnkle][3] = 0.2;
  assert.ok(!wholeBodyInFrame(noFeet), "neither ankle visible");
  // Feet below the bottom of the picture.
  const cropped = body();
  cropped[L.leftAnkle][1] = 1.1;
  assert.ok(!wholeBodyInFrame(cropped), "an ankle outside the frame");
  const noHead = body();
  noHead[L.nose][1] = -0.1;
  assert.ok(!wholeBodyInFrame(noHead), "the head above the frame");
  // When the model reports presence, a joint it says isn't in the picture doesn't count.
  const absent = body().map((p) => [...p, 0.99]);
  absent[L.leftKnee][4] = 0.1;
  assert.ok(!wholeBodyInFrame(absent), "a knee the model says isn't present");
});

test("shoulders the model turned too far come back to where they face, and right ones are left alone", () => {
  const body = createMannequin();
  // Someone turning from the front to 60 degrees and back, with the depth between the shoulders exaggerated.
  const turning = (exaggerated: number, turn: (i: number) => number) =>
    Array.from({ length: 60 }, (_, i) => {
      pose(body, { Hips: [0, turn(i), 0], LeftUpperArm: [0, 0, 40] }, new Vector3(0, 0.95, 0));
      const points = landmarks(body).map((p) => p.clone());
      const extra = ((points[L.leftShoulder].z - points[L.rightShoulder].z) * (exaggerated - 1)) / 2;
      for (const j of [11, 13, 15, 17, 19, 21]) points[j].z += extra;
      for (const j of [12, 14, 16, 18, 20, 22]) points[j].z -= extra;
      return points;
    });
  const there = (i: number) => 60 * Math.sin((i / 59) * Math.PI);
  const found = Array.from({ length: 60 }, () => true);
  const facing = (points: Vector3[]) => (Math.atan2(points[L.leftShoulder].z - points[L.rightShoulder].z, points[L.leftShoulder].x - points[L.rightShoulder].x) * 180) / Math.PI;

  const right = turning(1, there);
  const wrong = turning(1.45, there);
  assert.ok(Math.abs(facing(wrong[30]) - facing(right[30])) > 7, "the exaggerated body starts out over-turned");
  const factor = evenShoulders(wrong, found);
  assert.ok(Math.abs(factor - 1.45) < 0.08, `factor ${factor}`);
  for (let i = 0; i < 60; i++) {
    assert.ok(Math.abs(facing(wrong[i]) - facing(right[i])) < 2, `frame ${i}: ${facing(wrong[i])} against ${facing(right[i])}`);
    // The hand moved with the shoulder, so the arm points the way it did.
    assert.ok(wrong[i][L.leftWrist].distanceTo(right[i][L.leftWrist]) < 0.02);
  }
  // Nothing to undo when the widths already agree, or in a clip filmed from the front.
  assert.ok(evenShoulders(right, found) < 1.03);
  assert.equal(evenShoulders(turning(1, () => 5), found), 1);
});

test("a long stretch with nobody in view doesn't pull the frames beside it toward zero", () => {
  const body = createMannequin();
  pose(body, {});
  const frames = Array.from({ length: 60 }, () => landmarks(body).map((p) => p.clone().add(new Vector3(0, -1, -4))));
  const capture = captureOf(frames, 24);
  // Half a second with no pose, longer than the gaps that get filled.
  for (let i = 20; i < 32; i++) Object.assign(capture.frames[i], { image: null, world: null });
  const track = prepareTrack(capture);
  const nose = (i: number) => track.joints[i][L.nose].y;
  for (const i of [19, 32, 33]) assert.ok(Math.abs(nose(i) - nose(0)) < 0.005, `frame ${i}: nose at ${nose(i)} vs ${nose(0)}`);
  assert.equal(track.valid.filter((v: boolean) => !v).length, 12, "the empty frames stay invalid");
});

test("a planted foot is detected, and foot locking stops it sliding", () => {
  const { motion, rig, model } = slidingMotion();
  const feet = trackFeet(motion, rig, solePoints(rig, model));
  const contacts = findContacts(feet, motion.fps);
  assert.ok(contacts.left.filter(Boolean).length > 30, "the left foot is planted");
  const before = footSlide(feet, contacts).cmPerFrame;
  assert.ok(before > 0.3, `it slides ${before} cm a frame before`);
  const result = lockFeet(motion, rig, model);
  assert.ok(result.after.cmPerFrame < 0.05, `and ${result.after.cmPerFrame} cm a frame after`);
  // Bones still only rotate.
  for (const b of rig.all) if (b !== rig.bones.hips) assert.ok(b.position.distanceTo(rig.restPosition.get(b)) < 1e-9);
});

// A jump straight up: a second standing, 0.6 s in the air peaking 0.3 m up, a second standing.
function jumpingMotion() {
  const body = createMannequin();
  pose(body, {}, new Vector3(0, 0.93, 0));
  const standing = landmarks(body);
  const fps = 24;
  const flight = 0.6 * fps;
  const rise = (i: number) => (i < fps || i >= fps + flight ? 0 : 0.3 * Math.sin((Math.PI * (i - fps)) / flight));
  const frames = Array.from({ length: 2 * fps + flight }, (_, i) => standing.map((p) => p.clone().add(new Vector3(0, rise(i), 0))));
  const model = createMannequin();
  const rig = describeRig(model);
  return { motion: retarget(trackFrom(frames, fps), rig, LEVEL), rig, model, rise };
}

test("foot locking keeps a jump in the air: the hips' height between plants isn't pulled toward the floor", () => {
  const { motion, rig, model, rise } = jumpingMotion();
  const hipsY = (i: number) => motion.hips[i * 3 + 1];
  const before = Array.from({ length: motion.n }, (_, i) => hipsY(i));
  lockFeet(motion, rig, model);
  const after = Array.from({ length: motion.n }, (_, i) => hipsY(i));
  // Measured against standing, before and after, so the floor's level doesn't matter.
  const peak = (ys: number[]) => Math.max(...ys) - ys[5];
  assert.ok(Math.abs(peak(before) - 0.3) < 0.02, `the input jumps ${peak(before)} m`);
  // The correction between plants used to be a cubic eased from the plants' last per-frame slopes; over a
  // flight that overshot and pulled the hips down (live: a 0.22 m jump came out at 0.03 m).
  assert.ok(peak(after) > 0.25, `the jump keeps ${peak(after).toFixed(3)} m of its 0.3 m`);
  for (let i = 0; i < motion.n; i++) {
    const lift = after[i] - after[5];
    assert.ok(lift > rise(i) - 0.06, `frame ${i}: hips ${lift.toFixed(3)} m up while the body is ${rise(i).toFixed(3)} m up`);
  }
});

test("the feet's sole points come from the rest pose, whatever pose retargeting left the bones in", () => {
  const model = createMannequin();
  const rig = describeRig(model);
  const atRest = solePoints(rig, model);
  // Retargeting leaves the bones in the last frame's pose: here the body turned 90° with a knee bent.
  pose(model, { Hips: [0, 90, 0], LeftUpperLeg: [-40, 0, 0], LeftLowerLeg: [70, 0, 0], RightFoot: [30, 0, 0] });
  const afterPose = solePoints(rig, model);
  for (const side of ["left", "right"] as const) {
    for (const point of ["heel", "toe"] as const) {
      const d = atRest[side][point].distanceTo(afterPose[side][point]);
      assert.ok(d < 1e-6, `${side} ${point} moved ${d} m`);
    }
  }
  assert.ok(Math.abs(atRest.floor - afterPose.floor) < 1e-6, "same floor");
});

test("loopMotion() cuts a repeating move so its last frame runs into its first", () => {
  const body = createMannequin();
  const frames: Vector3[][] = [];
  for (let i = 0; i < 90; i++) {
    const a = Math.sin((i / 30) * 2 * Math.PI) * 60;
    pose(body, { LeftUpperArm: [0, 0, a], RightUpperArm: [0, 0, -a] });
    frames.push(landmarks(body));
  }
  const model = createMannequin();
  const rig = describeRig(model);
  const motion = retarget(trackFrom(frames), rig, LEVEL);
  const looped = loopMotion(motion, rig);
  assert.equal((looped.to - looped.from) % 30, 0, `a whole number of cycles: ${looped.from} to ${looped.to}`);
  const k = motion.bones.indexOf(rig.bones.leftUpperArm);
  const track = looped.motion.rotations[k];
  const frame = (i: number) => new Quaternion().fromArray(track, i * 4);
  const n = looped.motion.n;
  assert.equal(n, looped.to - looped.from + 1, "the clip ends on its first frame again");
  // The last frame is the first one, so a player that wraps at the clip's duration doesn't jump.
  assert.ok(frame(n - 1).angleTo(frame(0)) < 2e-3, `last frame is the first: ${frame(n - 1).angleTo(frame(0))}`);
  // And the motion keeps its speed into the seam: each of the last frames moves about as far as the
  // same frames of the source motion did, instead of slowing to a stop.
  const source = motion.rotations[k];
  const sourceFrame = (i: number) => new Quaternion().fromArray(source, i * 4);
  for (let i = n - 6; i < n - 1; i++) {
    const step = frame(i).angleTo(frame(i + 1));
    const expected = sourceFrame(looped.from + i).angleTo(sourceFrame(looped.from + i + 1));
    assert.ok(Math.abs(step - expected) <= expected * 0.35 + 1e-3, `frame ${i}: step ${step.toFixed(4)} vs ${expected.toFixed(4)}`);
  }
});

test("loopMotion() keeps the speed at the seam when the best loop isn't exact", () => {
  // A swing whose amplitude grows, so no two cycles match and the blend has a real gap to close.
  const body = createMannequin();
  const frames: Vector3[][] = [];
  for (let i = 0; i < 90; i++) {
    const a = Math.sin((i / 30) * 2 * Math.PI) * (40 + i * 0.3);
    pose(body, { LeftUpperArm: [0, 0, a], RightUpperArm: [0, 0, -a] });
    frames.push(landmarks(body));
  }
  const model = createMannequin();
  const rig = describeRig(model);
  const motion = retarget(trackFrom(frames), rig, LEVEL);
  const looped = loopMotion(motion, rig);
  const k = motion.bones.indexOf(rig.bones.leftUpperArm);
  const frame = (i: number) => new Quaternion().fromArray(looped.motion.rotations[k], i * 4);
  const n = looped.motion.n;
  assert.ok(frame(n - 1).angleTo(frame(0)) < 2e-3, `lands on the first frame: ${frame(n - 1).angleTo(frame(0))}`);
  const steps = Array.from({ length: n - 1 }, (_, i) => frame(i).angleTo(frame(i + 1)));
  const typical = steps.slice().sort((a, b) => a - b)[Math.floor(steps.length / 2)];
  const lastSteps = steps.slice(-4);
  // No frame near the seam stands still or jumps.
  for (const step of lastSteps) assert.ok(step > typical * 0.2 && step < typical * 3, `seam step ${step.toFixed(4)} vs typical ${typical.toFixed(4)}`);
});

test("jitter() measures turning speed and frame-to-frame noise separately", () => {
  const n = 60;
  const smooth = new Float32Array(n * 4);
  const shaky = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (i / 30) * Math.PI).toArray(smooth, i * 4);
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (i % 2) * 0.05).toArray(shaky, i * 4);
  }
  const a = jitter({ fps: 30, n, rotations: [smooth] });
  assert.ok(Math.abs(a.degPerSecond - 180) < 1, `${a.degPerSecond}`);
  assert.ok(a.noiseDegPerSecond < 0.5);
  const b = jitter({ fps: 30, n, rotations: [shaky] });
  assert.ok(b.noiseDegPerSecond > 40, `${b.noiseDegPerSecond}`);
});

test("solveMotion() runs the whole motion step and reports its numbers", () => {
  const body = createMannequin();
  const frames: Vector3[][] = [];
  for (let i = 0; i < 60; i++) {
    pose(body, { LeftUpperArm: [0, 0, Math.sin(i / 10) * 50], LeftLowerArm: [0, -40, 0] });
    frames.push(landmarks(body).map((p) => p.clone().add(new Vector3(0, -1.1, -4))));
  }
  const model = createMannequin();
  const solved = solveMotion(captureOf(frames), model, { loop: false });
  assert.equal(solved.motion.n, 60);
  assert.equal(solved.report.fullBody, 1);
  assert.ok(solved.report.noiseDegPerSecond < 5, `noise ${solved.report.noiseDegPerSecond}`);
  applyFrame(solved.motion, solved.rig, 30);
  assert.ok(solved.rig.bones.hips.getWorldPosition(new Vector3()).y > 0.8, "hips above the floor");
});

test("a clip too short to loop is left as it is, reported as not looped, and a second character can follow", () => {
  const body = createMannequin();
  const frames: Vector3[][] = [];
  for (let i = 0; i < 20; i++) {
    pose(body, { LeftUpperArm: [0, 0, Math.sin(i / 4) * 40] });
    frames.push(landmarks(body).map((p) => p.clone().add(new Vector3(0, -1.1, -4))));
  }
  const first = solveMotion(captureOf(frames), createMannequin(), { loop: true });
  assert.equal(first.report.loop, null);
  assert.equal(first.motion.n, 20);
  // What the page does next for a custom character or in-place travel: pass the first loop window on.
  const second = solveMotion(captureOf(frames), createMannequin(), { loop: true, loopWindow: first.report.loop, rootMotion: "in-place" });
  assert.equal(second.motion.n, 20);
});

// A person stepping across the picture: 1.2 m to the right over 2 s, starting left of center.
function crossing() {
  const body = createMannequin();
  const frames: Vector3[][] = [];
  for (let i = 0; i < 60; i++) {
    const swing = Math.sin(i / 4) * 25;
    pose(body, { LeftUpperLeg: [-swing, 0, 0], RightUpperLeg: [swing, 0, 0], LeftUpperArm: [0, 0, 70], RightUpperArm: [0, 0, -70] });
    frames.push(landmarks(body).map((p) => p.clone().add(new Vector3(-0.6 + i * 0.02, -1.1, -4.5))));
  }
  return captureOf(frames);
}

// The Hips position channels of a BVH, in centimeters.
function hipsPositions(bvh: string): number[][] {
  return bvh.split("MOTION\n")[1].trim().split("\n").slice(2).map((line) => line.trim().split(/\s+/).slice(0, 3).map(Number));
}

test("the BVH follows the Travel setting: in place it stays centered, with root motion it travels", () => {
  const capture = crossing();
  const inPlace = solveOutputs(capture, createMannequin(), { loop: false, rootMotion: "in-place" });
  // The judged motion always keeps the travel, so it lines up with the video.
  assert.notEqual(inPlace.bvh, inPlace.judged);
  assert.equal(inPlace.exported, inPlace.bvh, "with no character of the user's, the GLB and BVH share one solve");
  const still = hipsPositions(toBVH(inPlace.bvh.motion, inPlace.bvh.rig, inPlace.bvh.root));
  const xs = still.map((p) => p[0]);
  const zs = still.map((p) => p[2]);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  // Was: the Hips X channel travelled 47 to 66 cm in place, starting where the person stood.
  assert.ok(Math.max(...xs) - Math.min(...xs) < 10, `in place, the hips move ${(Math.max(...xs) - Math.min(...xs)).toFixed(1)} cm across`);
  assert.ok(Math.abs(mean(xs)) < 5 && Math.abs(mean(zs)) < 5, `in place, the hips are centered: x ${mean(xs).toFixed(1)} cm, z ${mean(zs).toFixed(1)} cm`);

  const travelling = solveOutputs(capture, createMannequin(), { loop: false, rootMotion: "root" });
  assert.equal(travelling.bvh, travelling.judged);
  const moved = hipsPositions(toBVH(travelling.bvh.motion, travelling.bvh.rig, travelling.bvh.root)).map((p) => p[0]);
  assert.ok(moved.at(-1)! - moved[0] > 80, `with root motion, the hips travel ${(moved.at(-1)! - moved[0]).toFixed(1)} cm`);
});

test("in place on the user's own character, the GLB's hips stay centered over the rest position", () => {
  const capture = crossing();
  const character = createMannequin();
  const { exported, bvh } = solveOutputs(capture, createMannequin(), { loop: false, rootMotion: "in-place", character: { model: character } });
  assert.notEqual(exported, bvh);
  assert.equal(exported.root, null, "no root track in place");
  const xs = Array.from({ length: exported.motion.n }, (_, i) => exported.motion.hips[i * 3]);
  const zs = Array.from({ length: exported.motion.n }, (_, i) => exported.motion.hips[i * 3 + 2]);
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  // Was: in-place output sat 0.22 m to one side on a Mixamo character, where the person started.
  assert.ok(Math.abs(mean(xs)) < 0.05 && Math.abs(mean(zs)) < 0.05, `hips at x ${mean(xs).toFixed(3)} m, z ${mean(zs).toFixed(3)} m`);
  assert.ok(Math.max(...xs) - Math.min(...xs) < 0.1);
});

// What the pose model reports when it has the body back to front: every left joint named right, and depth mirrored.
function backToFront(frame: { image: number[][]; world: number[][] }) {
  const partner = (j: number) => (j === 0 ? 0 : j <= 3 ? j + 3 : j <= 6 ? j - 3 : j % 2 ? j + 1 : j - 1);
  return { ...frame, image: frame.image.map((_, j) => frame.image[partner(j)]), world: frame.world.map((_, j) => frame.world[partner(j)].map((v, axis) => (axis === 2 ? -v : v))) };
}

// Seen live on 2026-12-21: in a star jump with hair over the face, 6 of 121 frames came out back to front, so the
// character spun round in the air and back.
test("frames the pose model has back to front are turned round, and a real turn is left alone", () => {
  const body = createMannequin();
  const frames = Array.from({ length: 40 }, (_, i) => {
    pose(body, { LeftUpperArm: [0, 0, 40 - i], RightUpperArm: [0, 0, 60] });
    return landmarks(body).map((p) => p.clone().add(new Vector3(0, -1, -4)));
  });
  const good = captureOf(frames);
  const bad = structuredClone(good);
  for (const i of [12, 20, 21, 25]) bad.frames[i] = backToFront(bad.frames[i]) as (typeof bad.frames)[number];
  const fixed = fixTurns(bad.frames);
  assert.equal(fixed.turned, 4);
  assert.deepEqual(fixed.frames.map((f: { image: number[][] }) => f.image), good.frames.map((f) => f.image));
  assert.equal(solveMotion(bad, createMannequin(), {}).report.turnedFrames, 4);

  // A full spin in about half a second: the body really does face away for half of it.
  const spin = captureOf(
    Array.from({ length: 16 }, (_, i) => {
      pose(body, { LeftUpperArm: [0, 0, -60], RightUpperArm: [0, 0, 30] });
      return landmarks(body).map((p) => p.clone().applyAxisAngle(new Vector3(0, 1, 0), (i / 16) * 2 * Math.PI).add(new Vector3(0, -1, -4)));
    }),
  );
  assert.equal(fixTurns(spin.frames).turned, 0);
});

test("across and up come from the picture, and depth from the world landmarks", () => {
  const body = createMannequin();
  pose(body, { RightUpperArm: [0, 60, 0] });
  const frames = Array.from({ length: 10 }, () => landmarks(body).map((p) => p.clone().add(new Vector3(0.3, -1, -4))));
  const capture = captureOf(frames);
  // The world landmarks have the hand 20 cm too high, as they do on real clips.
  for (const frame of capture.frames) frame.world[L.leftWrist][1] -= 0.2;
  const track = prepareTrack(capture);
  const hip = frames[5][L.leftHip].clone().add(frames[5][L.rightHip]).multiplyScalar(0.5);
  for (const j of [L.leftWrist, L.rightWrist, L.nose, L.leftAnkle]) {
    const truth = frames[5][j].clone().sub(hip);
    assert.ok(track.joints[5][j].distanceTo(truth) < 0.03, `joint ${j}: ${track.joints[5][j].toArray()} vs ${truth.toArray()}`);
  }
});

test("a pinned foot eases in and out of its plant instead of snapping", () => {
  const body = createMannequin();
  // The left foot lands, stays down while the body moves on, and lifts.
  const frames = Array.from({ length: 48 }, (_, i) => {
    const swing = i < 16 ? 16 - i : i > 32 ? i - 32 : 0;
    pose(body, { LeftUpperLeg: [-10 - swing * 3, 0, 0], LeftLowerLeg: [8 + swing * 5, 0, 0], RightUpperLeg: [-10, 0, 0], RightLowerLeg: [12, 0, 0] }, new Vector3(0, 0.93, 0));
    return landmarks(body).map((p) => p.clone().add(new Vector3(0, 0, i * 0.01)));
  });
  const model = createMannequin();
  const rig = describeRig(model);
  const motion = retarget(trackFrom(frames, 24), rig, LEVEL);
  const { contacts } = lockFeet(motion, rig, model);
  assert.ok(contacts.left.some(Boolean) && !contacts.left.every(Boolean), `the foot lands and lifts: ${contacts.left.map(Number).join("")}`);
  const shin = motion.rotations[motion.bones.indexOf(rig.bones.leftLowerLeg)];
  let snap = 0;
  for (let i = 1; i < motion.n; i++) snap = Math.max(snap, new Quaternion().fromArray(shin, i * 4 - 4).angleTo(new Quaternion().fromArray(shin, i * 4)));
  assert.ok((snap * 180) / Math.PI < 12, `the shin jumps ${((snap * 180) / Math.PI).toFixed(1)}° in a frame`);
});
