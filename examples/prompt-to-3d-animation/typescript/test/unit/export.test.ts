import assert from "node:assert/strict";
import { test } from "node:test";
import { AnimationMixer, Euler, Quaternion, Vector3, type Bone, type Object3D } from "three";
import { BVHLoader } from "three/addons/loaders/BVHLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { calmestOrder, clipName, toBVH, toClip, toGLB, unwrapEuler } from "../../public/motion/export.js";
// @ts-ignore
import { createMannequin } from "../../public/motion/mannequin.js";
// @ts-ignore
import { retarget } from "../../public/motion/retarget.js";
// @ts-ignore
import { describeRig, resetPose } from "../../public/motion/rig.js";
import { LEVEL, landmarks, pose, trackFrom } from "./pose-helpers.ts";

// GLTFExporter reads blobs with FileReader, which Node doesn't have. This is the part of it the exporter uses.
class NodeFileReader {
  result: ArrayBuffer | string | null = null;
  onloadend: (() => void) | null = null;
  readAsArrayBuffer(blob: Blob) {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend?.();
    });
  }
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((buffer) => {
      this.result = `data:${blob.type || "application/octet-stream"};base64,${Buffer.from(buffer).toString("base64")}`;
      this.onloadend?.();
    });
  }
}
(globalThis as { FileReader?: unknown }).FileReader ??= NodeFileReader;

function waving() {
  const body = createMannequin();
  const frames = [];
  for (let i = 0; i < 24; i++) {
    pose(body, { LeftUpperArm: [0, 0, 30 + Math.sin(i / 3) * 40], LeftLowerArm: [0, -60, 0], RightUpperLeg: [-20, 0, 0], RightLowerLeg: [30, 0, 0] });
    frames.push(landmarks(body));
  }
  const model = createMannequin();
  const rig = describeRig(model);
  const motion = retarget(trackFrom(frames, 24), rig, LEVEL);
  resetPose(rig);
  return { model, rig, motion };
}

test("clip names keep letters, digits, spaces, and dashes", () => {
  assert.equal(clipName("Jab-cross!"), "Jab-cross");
  assert.equal(clipName("<script>"), "script");
  assert.equal(clipName("???"), "Move");
});

test("the GLB re-imports with the same tracks, duration, and values", async () => {
  const { model, rig, motion } = waving();
  const clip = toClip(motion, rig, null, "Wave");
  const glb = await toGLB(model, clip);
  assert.equal(new DataView(glb).getUint32(0, true), 0x46546c67, "starts with glTF");
  const gltf = await new GLTFLoader().parseAsync(glb, "");
  assert.equal(gltf.animations.length, 1);
  const back = gltf.animations[0];
  assert.equal(back.name, "Wave");
  assert.ok(Math.abs(back.duration - clip.duration) < 1e-4, `${back.duration} vs ${clip.duration}`);
  assert.equal(back.tracks.length, clip.tracks.length);
  for (const track of clip.tracks) {
    const same = back.tracks.find((t) => t.name === track.name);
    assert.ok(same, `track ${track.name} is in the GLB`);
    assert.equal(same.times.length, track.times.length);
    for (let i = 0; i < track.values.length; i++) assert.ok(Math.abs(same.values[i] - track.values[i]) < 1e-5, `${track.name}[${i}]`);
  }
  // And it plays: the left arm in the re-imported model turns the way the motion says at frame 12.
  const imported = gltf.scene;
  const mixer = new AnimationMixer(imported);
  mixer.clipAction(back).play();
  mixer.setTime(12 / 24);
  const arm = imported.getObjectByName("LeftUpperArm") as Bone;
  const k = motion.bones.indexOf(rig.bones.leftUpperArm);
  assert.ok(arm.quaternion.angleTo(new Quaternion().fromArray(motion.rotations[k], 12 * 4)) < 1e-4);
  void (imported as Object3D);
});

test("the BVH has the mannequin's skeleton, and its frames turn the joints the same way", () => {
  const { rig, motion } = waving();
  const text = toBVH(motion, rig, null);
  assert.match(text, /^HIERARCHY\nROOT Hips\n/);
  assert.match(text, new RegExp(`Frames: ${motion.n}\nFrame Time: ${(1 / 24).toFixed(6)}`));
  // A looped motion ends on its first frame again, which the BVH leaves out.
  assert.match(toBVH(motion, rig, null, { looped: true }), new RegExp(`Frames: ${motion.n - 1}\n`));
  const bvh = new BVHLoader().parse(text);
  const names = bvh.skeleton.bones.map((b) => b.name);
  for (const name of ["Hips", "Spine", "Chest", "Neck", "Head", "LeftUpperArm", "LeftLowerArm", "LeftHand", "RightUpperLeg", "RightFoot", "LeftToes"]) assert.ok(names.includes(name), name);
  const track = bvh.clip.tracks.find((t) => t.name === "LeftUpperArm.quaternion");
  assert.ok(track);
  const k = motion.bones.indexOf(rig.bones.leftUpperArm);
  for (const i of [0, 7, 23]) {
    const a = new Quaternion().fromArray(track.values, i * 4);
    const b = new Quaternion().fromArray(motion.rotations[k], i * 4);
    assert.ok(a.angleTo(b) < 1e-3, `frame ${i}: ${a.angleTo(b)}`);
  }
  // Offsets are in centimeters.
  assert.match(text, /JOINT LeftLowerArm\n\s+\{\n\s+OFFSET 28\.0000 0\.0000 0\.0000/);
});

test("BVH export refuses a skeleton whose rest rotations aren't zero", () => {
  const { model, motion } = waving();
  const rig = describeRig(model);
  rig.restLocal.set(rig.bones.leftUpperArm, new Quaternion(0, 0, 0.7071068, 0.7071068));
  assert.throws(() => toBVH(motion, rig, null), /rest rotations/);
});

// The values in each BVH channel, by joint name: Hips has six (position then rotation), the rest three.
export function bvhChannels(text: string): Map<string, number[][]> {
  const names = [...text.matchAll(/^\s*(?:ROOT|JOINT) (\S+)/gm)].map((m) => m[1]);
  const rows = text.split("MOTION\n")[1].trim().split("\n").slice(2).map((line) => line.trim().split(/\s+/).map(Number));
  const out = new Map<string, number[][]>();
  let column = 0;
  for (const name of names) {
    const width = name === names[0] ? 6 : 3;
    out.set(name, rows.map((row) => row.slice(column, column + width)));
    column += width;
  }
  return out;
}

test("unwrapEuler picks the same rotation nearest the previous frame's angles", () => {
  // The flip seen in a backflip's BVH: -174 then +168 is 18 degrees, not 342.
  assert.deepEqual(unwrapEuler([168, 10, 0], [-174, 10, 0]), [-192, 10, 0]);
  // Past the gimbal lock, the other equivalent set is the continuous one: (z + 180, 180 - x, y + 180).
  const [z, x, y] = unwrapEuler([-178, 85, -175], [3, 93, 4]);
  assert.ok(Math.abs(z - 2) < 1e-9 && Math.abs(x - 95) < 1e-9 && Math.abs(y - 5) < 1e-9, `${[z, x, y]}`);
  // Both describe the same rotation.
  const d = Math.PI / 180;
  const a = new Quaternion().setFromEuler(new Euler(85 * d, -175 * d, -178 * d, "ZXY"));
  const b = new Quaternion().setFromEuler(new Euler(x * d, y * d, z * d, "ZXY"));
  assert.ok(a.angleTo(b) < 1e-9);
  assert.deepEqual(unwrapEuler([1, 2, 3]), [1, 2, 3], "the first frame is kept as it is");
});

test("a knee bent past 90 degrees and hips going round in a flip keep continuous BVH channels, and still turn the same way", () => {
  const { rig, motion } = waving();
  // A tuck: the knee bends from straight to 150 degrees and back, with a little twist, so its Z, X, Y
  // angles pass the gimbal lock at 90 that made the channels jump (-174, +168, +26) on a live backflip.
  const n = motion.n;
  const d = Math.PI / 180;
  const knee = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const bend = 150 * Math.sin((Math.PI * i) / (n - 1));
    new Quaternion().setFromEuler(new Euler(bend * d, 6 * Math.sin(i) * d, 4 * Math.cos(i) * d, "XYZ")).toArray(knee, i * 4);
  }
  // And the hips turn all the way over, as in a backflip, wobbling a little side to side.
  const flip = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    new Quaternion().setFromEuler(new Euler((-360 * i * d) / (n - 1), 5 * Math.sin(i / 2) * d, 3 * Math.sin(i) * d, "XYZ")).toArray(flip, i * 4);
  }
  for (const [bone, track] of [[rig.bones.leftLowerLeg, knee], [rig.bones.hips, flip]] as const) {
    const k = motion.bones.indexOf(bone);
    if (k >= 0) motion.rotations[k] = track;
    else {
      motion.bones.push(bone);
      motion.rotations.push(track);
    }
  }
  const text = toBVH(motion, rig, null);
  const channels = bvhChannels(text);
  let worst = 0;
  for (const [name, frames] of channels) {
    for (let i = 1; i < frames.length; i++) {
      for (let c = name === "Hips" ? 3 : 0; c < frames[i].length; c++) worst = Math.max(worst, Math.abs(frames[i][c] - frames[i - 1][c]));
    }
  }
  // The bend moves about 20 degrees a frame at most here; a flip would be 150 or more.
  assert.ok(worst < 30, `largest jump between frames: ${worst.toFixed(1)} degrees`);
  // Legs and hips list Y, Z, X, so the bend is the last channel; the arms keep Z, X, Y.
  assert.match(text, /JOINT LeftLowerLeg\n\s+\{\n\s+OFFSET [-\d. ]+\n\s+CHANNELS 3 Yrotation Zrotation Xrotation/);
  assert.match(text, /JOINT LeftLowerArm\n\s+\{\n\s+OFFSET [-\d. ]+\n\s+CHANNELS 3 Zrotation Xrotation Yrotation/);
  // The knee's X channel goes past 90 instead of folding back, and the hips' goes all the way round.
  assert.ok(Math.max(...(channels.get("LeftLowerLeg") ?? []).map((f) => f[2])) > 140);
  const hipsX = (channels.get("Hips") ?? []).map((f) => f[5]);
  assert.ok(Math.abs(hipsX.at(-1)! - hipsX[0]) > 300, `the hips turn ${hipsX.at(-1)! - hipsX[0]} degrees`);
  // And the BVH still describes the same rotations.
  const clip = new BVHLoader().parse(text).clip;
  for (const [name, truth] of [["LeftLowerLeg", knee], ["Hips", flip]] as const) {
    const track = clip.tracks.find((t) => t.name === `${name}.quaternion`);
    assert.ok(track, name);
    for (let i = 0; i < n; i++) {
      const angle = new Quaternion().fromArray(track.values, i * 4).angleTo(new Quaternion().fromArray(truth, i * 4));
      assert.ok(angle < 1e-3, `${name} frame ${i}: ${angle}`);
    }
  }
});

test("an arm whose usual BVH order locks up gets one that doesn't, and still turns the same way", () => {
  const deg = Math.PI / 180;
  // Twisted 90 degrees, which is where ZXY locks, and wobbling 6 degrees around that.
  const n = 40;
  const track = new Float32Array(n * 4);
  const twisted = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 90 * deg);
  for (let i = 0; i < n; i++) {
    const wobble = new Quaternion().setFromAxisAngle(new Vector3(Math.cos(i), Math.sin(i), 0), 6 * deg);
    wobble.multiply(twisted).toArray(track, i * 4);
  }
  const { order, angles, step } = calmestOrder(track, n, "ZXY");
  assert.notEqual(order, "ZXY");
  assert.ok(step < 30, `largest step ${step}`);
  angles.forEach((a: [number, number, number], i: number) => {
    const by = Object.fromEntries([...order].map((axis, k) => [axis, a[k] * deg]));
    const back = new Quaternion().setFromEuler(new Euler(by.X, by.Y, by.Z, order));
    assert.ok(back.angleTo(new Quaternion().fromArray(track, i * 4).normalize()) < 1e-3, `frame ${i}`);
  });
  // A calm joint keeps the usual order, and so does one that doesn't move.
  const swing = Array.from({ length: n }, (_, i) => new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), i * deg).toArray()).flat();
  assert.equal(calmestOrder(swing, n, "ZXY").order, "ZXY");
  assert.equal(calmestOrder(undefined, 3, "YZX").order, "YZX");
});
