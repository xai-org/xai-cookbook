import assert from "node:assert/strict";
import { test } from "node:test";
import { Bone, Group, Quaternion, Vector3 } from "three";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { createMannequin } from "../../public/motion/mannequin.js";
// @ts-ignore
import { applyFrame, basis, bendAxes, delta, findStage, fitPlane, neckLean, retarget } from "../../public/motion/retarget.js";
// @ts-ignore
import { describeRig } from "../../public/motion/rig.js";
import { LEVEL, angleBetween, bone, landmarks, pose, trackFrom } from "./pose-helpers.ts";

const BONES = ["Hips", "Spine", "Chest", "Head", "LeftUpperArm", "LeftLowerArm", "LeftHand", "RightUpperArm", "RightLowerArm", "RightHand", "LeftUpperLeg", "LeftLowerLeg", "LeftFoot", "RightUpperLeg", "RightLowerLeg", "RightFoot"];

// Poses one mannequin, retargets its landmarks onto another, and returns the world rotation error per bone.
function roundTrip(angles: Record<string, [number, number, number]>, hips?: Vector3) {
  const source = createMannequin();
  pose(source, angles, hips);
  const points = landmarks(source);
  const target = createMannequin();
  const rig = describeRig(target);
  const motion = retarget(trackFrom([points]), rig, LEVEL);
  applyFrame(motion, rig, 0);
  target.updateMatrixWorld(true);
  const errors: Record<string, number> = {};
  for (const name of BONES) {
    errors[name] = angleBetween(bone(source, name).getWorldQuaternion(new Quaternion()), bone(target, name).getWorldQuaternion(new Quaternion()));
  }
  return { errors, source, target, motion, rig };
}

test("basis() builds a rotation from a primary and a secondary axis", () => {
  const q = basis(new Vector3(0, 0, 2), new Vector3(0, 1, 0.3));
  assert.ok(new Vector3(1, 0, 0).applyQuaternion(q).distanceTo(new Vector3(0, 0, 1)) < 1e-9);
  assert.ok(new Vector3(0, 1, 0).applyQuaternion(q).distanceTo(new Vector3(0, 1, 0)) < 1e-9);
  // Parallel axes still give a valid rotation.
  const p = basis(new Vector3(1, 0, 0), new Vector3(2, 0, 0));
  assert.ok(Math.abs(p.length() - 1) < 1e-9);
});

test("delta() takes the rest frame to the target frame", () => {
  const d = delta(new Vector3(0, 1, 0), new Vector3(0, 0, 1), new Vector3(1, 0, 0), new Vector3(0, 0, 1));
  assert.ok(new Vector3(1, 0, 0).applyQuaternion(d).distanceTo(new Vector3(0, 1, 0)) < 1e-9);
});

test("bendAxes() follows the bend, and a straight frame takes the axis from the bent ones around it", () => {
  const x = new Vector3(1, 0, 0);
  const up = new Vector3(0, 1, 0);
  const [bent] = bendAxes([x], [new Vector3(0, 0, 1)], [up], 24);
  assert.ok(bent.distanceTo(new Vector3(0, -1, 0)) < 0.05);
  // Straight in the middle frame, with a hair of bend the other way, which is what depth noise looks like.
  const lower = [new Vector3(0, 0, 1), new Vector3(1, 0, -0.01), new Vector3(0, 0, 1)];
  const axes = bendAxes([x, x, x], lower, [up, up, up], 24);
  assert.ok(axes[1].distanceTo(new Vector3(0, -1, 0)) < 0.05, `the straight frame's axis is ${axes[1].toArray()}`);
  // A limb that never bends keeps the neutral axis, and a frame with no pose has none.
  const straight = bendAxes([x, null, x], [x, null, x], [up, null, up], 24);
  assert.ok(straight[0].distanceTo(up) < 1e-6 && straight[1] === null && straight[2].distanceTo(up) < 1e-6);
});

test("a hunch rounds the back and keeps the shoulders where they were; standing straight doesn't", () => {
  // The neck leans the given degrees forward of a straight torso, on someone seen from the side.
  const lean = (degrees: number) => {
    const body = createMannequin();
    pose(body, { Neck: [degrees, 0, 0] });
    body.rotation.y = Math.PI / 2;
    body.updateMatrixWorld(true);
    const rig = describeRig(createMannequin());
    const motion = retarget(trackFrom([landmarks(body)]), rig, LEVEL);
    applyFrame(motion, rig, 0);
    const up = (name: string) => new Vector3(0, 1, 0).applyQuaternion(rig.bones[name].getWorldQuaternion(new Quaternion()));
    const chest = new Vector3(0, 1, 0).applyQuaternion(rig.spine[rig.spine.length - 1].getWorldQuaternion(new Quaternion()));
    const at = (name: string) => rig.bones[name].getWorldPosition(new Vector3());
    const shoulders = at("leftUpperArm").add(at("rightUpperArm")).multiplyScalar(0.5).sub(at("leftUpperLeg").add(at("rightUpperLeg")).multiplyScalar(0.5));
    return { bend: (up("hips").angleTo(chest) * 180) / Math.PI, shoulders };
  };
  assert.ok(lean(0).bend < 1);
  const hunched = lean(80);
  assert.ok(hunched.bend > 25, `the back bends ${hunched.bend.toFixed(0)}°`);
  assert.ok((hunched.shoulders.angleTo(new Vector3(0, 1, 0)) * 180) / Math.PI < 6, "the shoulders stay over the hips");
});

test("neckLean() allows for the pose model overstating the neck's lean from the front", () => {
  const up = new Vector3(0, 1, 0);
  const neck = (degrees: number, forward: Vector3) => up.clone().multiplyScalar(Math.cos((degrees * Math.PI) / 180)).addScaledVector(forward, Math.sin((degrees * Math.PI) / 180));
  // Facing the camera (+z), upright people measured 50 to 62 degrees; from the side, 10 to 18.
  assert.equal(neckLean(up, neck(60, new Vector3(0, 0, 1)), new Vector3(0.35, 0, 0)), 0);
  assert.equal(neckLean(up, neck(18, new Vector3(1, 0, 0)), new Vector3(0, 0, -0.35)), 0);
  assert.ok(neckLean(up, neck(60, new Vector3(1, 0, 0)), new Vector3(0, 0, -0.35)) > 0.6);
});

test("the rest pose retargets to the rest pose", () => {
  const { errors } = roundTrip({});
  for (const [name, error] of Object.entries(errors)) assert.ok(error < 2, `${name} is off by ${error.toFixed(2)}°`);
});

test("known poses come back as the same bone rotations, twist included", () => {
  const LIMBS = ["LeftUpperArm", "LeftLowerArm", "RightUpperArm", "RightLowerArm", "LeftUpperLeg", "LeftLowerLeg", "RightUpperLeg", "RightLowerLeg", "Head"];
  const poses: Record<string, [number, number, number]>[] = [
    // Arms down at the sides with elbows bent forward, head turned.
    { LeftUpperArm: [0, 0, -70], LeftLowerArm: [0, -80, 0], RightUpperArm: [0, 0, 70], RightLowerArm: [0, 80, 0], Head: [0, 35, 0] },
    // Arms raised forward and up, torso leaning and twisted.
    { LeftUpperArm: [0, -80, 30], LeftLowerArm: [0, -60, 0], RightUpperArm: [0, 40, -50], RightLowerArm: [0, 45, 0], Spine: [15, 10, 0], Chest: [10, 10, 0] },
    // A squat, and a kick.
    { LeftUpperLeg: [-70, 0, 0], LeftLowerLeg: [90, 0, 0], RightUpperLeg: [-70, 0, 0], RightLowerLeg: [90, 0, 0] },
    { RightUpperLeg: [-60, 0, 5], RightLowerLeg: [50, 0, 0], LeftLowerArm: [0, -100, 0] },
  ];
  for (const angles of poses) {
    const { errors, source, target } = roundTrip(angles);
    for (const name of LIMBS) assert.ok(errors[name] < 6, `${name} is off by ${errors[name].toFixed(2)}° in ${JSON.stringify(angles)}`);
    // Hands and feet land where they were, relative to the shoulder or hip they hang from.
    for (const [end, root] of [["LeftHand", "LeftUpperArm"], ["RightHand", "RightUpperArm"], ["LeftFoot", "LeftUpperLeg"], ["RightFoot", "RightUpperLeg"]]) {
      const a = bone(source, end).getWorldPosition(new Vector3()).sub(bone(source, root).getWorldPosition(new Vector3()));
      const b = bone(target, end).getWorldPosition(new Vector3()).sub(bone(target, root).getWorldPosition(new Vector3()));
      assert.ok(a.distanceTo(b) < 0.03, `${end} is ${(a.distanceTo(b) * 100).toFixed(1)} cm away in ${JSON.stringify(angles)}`);
    }
    // The pelvis can't be seen, so it takes part of the thighs' swing (PELVIS_TORSO in retarget.js).
    // With the thighs at rest it matches; with both thighs raised 70° it tilts no more than 30°.
    // It also leans with the torso. With neither moved, it matches.
    const moved = Boolean(angles.LeftUpperLeg || angles.RightUpperLeg || angles.Spine || angles.Chest);
    assert.ok(errors.Hips < (moved ? 30 : 2), `Hips off by ${errors.Hips.toFixed(1)}° in ${JSON.stringify(angles)}`);
  }
});

test("frames before anyone is in view take the first pose, not the rest pose", () => {
  const source = createMannequin();
  pose(source, { LeftUpperArm: [0, 0, -70], RightUpperArm: [0, 0, 70] });
  const points = landmarks(source);
  const track = trackFrom([points, points, points, points]);
  track.valid = [false, false, true, true];
  track.found = [false, false, true, true];
  const rig = describeRig(createMannequin());
  const motion = retarget(track, rig, LEVEL);
  for (const rotations of motion.rotations) {
    for (let c = 0; c < 4; c++) assert.equal(rotations[c], rotations[8 + c], "frame 0 matches frame 2");
  }
  for (let c = 0; c < 3; c++) assert.equal(motion.hips[c], motion.hips[6 + c]);
});

test("retargeting only rotates: no bone changes length", () => {
  const { target, rig } = roundTrip({ LeftUpperArm: [0, -50, 20], LeftLowerArm: [0, -90, 0], LeftUpperLeg: [-40, 0, 0], LeftLowerLeg: [60, 0, 0] });
  for (const b of rig.all) {
    if (b === rig.bones.hips) continue;
    assert.ok(b.position.distanceTo(rig.restPosition.get(b)) < 1e-9, `${b.name} moved`);
  }
  void target;
});

test("a character twice as big gets the same rotations, and travel scaled to its legs", () => {
  const source = createMannequin();
  pose(source, { LeftUpperArm: [0, 0, -60] });
  const frames = [landmarks(source), landmarks(source).map((p) => p.clone().add(new Vector3(0.5, 0, 0)))];
  const target = createMannequin();
  target.scale.setScalar(2);
  const rig = describeRig(target);
  const motion = retarget(trackFrom(frames), rig, LEVEL);
  assert.ok(Math.abs(motion.scale - 2) < 1e-6, `scale ${motion.scale}`);
  applyFrame(motion, rig, 0);
  const x0 = rig.bones.hips.getWorldPosition(new Vector3()).x;
  applyFrame(motion, rig, 1);
  const x1 = rig.bones.hips.getWorldPosition(new Vector3()).x;
  assert.ok(Math.abs(x1 - x0 - 1) < 1e-6, `travel ${x1 - x0}`);
});

test("fitPlane() recovers a tilted floor", () => {
  const normal = new Vector3(0.2, 1, 0.1).normalize();
  const points = [];
  for (let x = -1; x <= 1; x += 0.25) for (let z = -1; z <= 1; z += 0.25) points.push(new Vector3(x, -(normal.x * x + normal.z * z) / normal.y, z));
  const plane = fitPlane(points);
  assert.ok(plane.normal.angleTo(normal) < 1e-6);
  assert.ok(plane.spread[0] > 1 && plane.spread[1] > 1);
});

test("findStage() puts the floor at y = 0 and the start under the origin", () => {
  const source = createMannequin();
  const frames = [];
  for (let i = 0; i < 20; i++) {
    pose(source, {}, new Vector3(0, 0.95, 0));
    frames.push(landmarks(source).map((p) => p.clone().add(new Vector3(0.3, -1.2, -4))));
  }
  const stage = findStage(trackFrom(frames));
  const hip = trackFrom(frames).root[0].clone().applyQuaternion(stage.rotation).add(stage.offset);
  assert.ok(Math.abs(hip.x) < 1e-9 && Math.abs(hip.z) < 1e-9);
  // The mannequin's hip joints are 0.90 m up; the foot points are near the floor.
  assert.ok(Math.abs(hip.y - 0.9) < 0.08, `hips at ${hip.y}`);
});

// A character unlike the mannequin: Mixamo names, an A-pose with the arms 45° down, every bone given an
// arbitrary orientation of its own (as rigs exported from other tools have), turned to face -z, and
// 1.2 times the size.
function otherRig() {
  const world: Record<string, [string | null, Vector3]> = {
    Hips: [null, new Vector3(0, 1.0, 0)],
    Spine: ["Hips", new Vector3(0, 1.12, 0)],
    Spine1: ["Spine", new Vector3(0, 1.25, 0)],
    Spine2: ["Spine1", new Vector3(0, 1.38, 0)],
    Neck: ["Spine2", new Vector3(0, 1.55, 0)],
    Head: ["Neck", new Vector3(0, 1.65, 0)],
  };
  const s45 = Math.SQRT1_2;
  for (const [side, x] of [["Left", -1], ["Right", 1]] as const) {
    // Facing -z, the character's left is at -x.
    world[`${side}Shoulder`] = ["Spine2", new Vector3(x * 0.05, 1.48, 0)];
    world[`${side}Arm`] = [`${side}Shoulder`, new Vector3(x * 0.18, 1.48, 0)];
    world[`${side}ForeArm`] = [`${side}Arm`, new Vector3(x * (0.18 + 0.27 * s45), 1.48 - 0.27 * s45, 0)];
    world[`${side}Hand`] = [`${side}ForeArm`, new Vector3(x * (0.18 + 0.52 * s45), 1.48 - 0.52 * s45, 0)];
    world[`${side}UpLeg`] = ["Hips", new Vector3(x * 0.1, 0.95, 0)];
    world[`${side}Leg`] = [`${side}UpLeg`, new Vector3(x * 0.1, 0.52, 0)];
    world[`${side}Foot`] = [`${side}Leg`, new Vector3(x * 0.1, 0.09, 0)];
    world[`${side}ToeBase`] = [`${side}Foot`, new Vector3(x * 0.1, 0.02, -0.14)];
  }
  const root = new Group();
  const bones = new Map<string, Bone>();
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (const [name, [parent, position]] of Object.entries(world)) {
    const bone = new Bone();
    bone.name = `mixamorig:${name}`;
    // An arbitrary world orientation for the bone, then its local transform under its parent.
    const q = new Quaternion(rand(), rand(), rand(), rand()).normalize();
    const parentBone = parent ? (bones.get(parent) as Bone) : null;
    (parentBone ?? root).add(bone);
    root.updateMatrixWorld(true);
    const parentWorld = parentBone ? parentBone.getWorldQuaternion(new Quaternion()) : new Quaternion();
    bone.quaternion.copy(parentWorld.clone().invert().multiply(q));
    bone.position.copy(parentBone ? parentBone.worldToLocal(position.clone()) : position);
    bones.set(name, bone);
  }
  root.scale.setScalar(1.2);
  root.updateMatrixWorld(true);
  return { root, bones };
}

test("retargeting works on a rig unlike the mannequin: other names, an A-pose, arbitrary bone axes, facing -z", () => {
  const LIMBS: [string, string, string, string][] = [
    ["LeftUpperArm", "LeftLowerArm", "LeftArm", "LeftForeArm"],
    ["LeftLowerArm", "LeftHand", "LeftForeArm", "LeftHand"],
    ["RightUpperArm", "RightLowerArm", "RightArm", "RightForeArm"],
    ["RightLowerArm", "RightHand", "RightForeArm", "RightHand"],
    ["LeftUpperLeg", "LeftLowerLeg", "LeftUpLeg", "LeftLeg"],
    ["LeftLowerLeg", "LeftFoot", "LeftLeg", "LeftFoot"],
    ["RightUpperLeg", "RightLowerLeg", "RightUpLeg", "RightLeg"],
    ["RightLowerLeg", "RightFoot", "RightLeg", "RightFoot"],
  ];
  const poses: Record<string, [number, number, number]>[] = [
    {},
    { LeftUpperArm: [0, 0, -70], LeftLowerArm: [0, -80, 0], RightUpperArm: [0, 40, -50], RightLowerArm: [0, 45, 0], LeftUpperLeg: [-60, 0, 0], LeftLowerLeg: [70, 0, 0] },
    { LeftUpperArm: [0, -80, 30], LeftLowerArm: [0, -60, 0], RightUpperLeg: [-40, 0, 10], RightLowerLeg: [50, 0, 0] },
  ];
  for (const angles of poses) {
    const source = createMannequin();
    pose(source, angles);
    const { root, bones } = otherRig();
    const rig = describeRig(root);
    assert.ok(rig.forward.z < -0.99, "the rig faces -z at rest");
    const motion = retarget(trackFrom([landmarks(source)]), rig, LEVEL);
    applyFrame(motion, rig, 0);
    root.updateMatrixWorld(true);
    const at = (b: Bone) => b.getWorldPosition(new Vector3());
    for (const [from, to, otherFrom, otherTo] of LIMBS) {
      const want = at(bone(source, to)).sub(at(bone(source, from))).normalize();
      const got = at(bones.get(otherTo) as Bone).sub(at(bones.get(otherFrom) as Bone)).normalize();
      const degrees = (want.angleTo(got) * 180) / Math.PI;
      assert.ok(degrees < 6, `${otherFrom}→${otherTo} points ${degrees.toFixed(1)}° off in ${JSON.stringify(angles)}`);
    }
    // The bend planes match too, so the twist came across, not just the directions.
    for (const [a, b, c, oa, ob, oc] of [["LeftUpperArm", "LeftLowerArm", "LeftHand", "LeftArm", "LeftForeArm", "LeftHand"], ["LeftUpperLeg", "LeftLowerLeg", "LeftFoot", "LeftUpLeg", "LeftLeg", "LeftFoot"]]) {
      const n1 = new Vector3().crossVectors(at(bone(source, b)).sub(at(bone(source, a))), at(bone(source, c)).sub(at(bone(source, b))));
      const n2 = new Vector3().crossVectors(at(bones.get(ob) as Bone).sub(at(bones.get(oa) as Bone)), at(bones.get(oc) as Bone).sub(at(bones.get(ob) as Bone)));
      if (n1.length() < 0.01) continue;
      const degrees = (n1.angleTo(n2) * 180) / Math.PI;
      assert.ok(degrees < 8, `${oa} bends in a plane ${degrees.toFixed(1)}° off in ${JSON.stringify(angles)}`);
    }
  }
});
