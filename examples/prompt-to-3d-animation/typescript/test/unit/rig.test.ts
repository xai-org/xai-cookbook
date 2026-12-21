import assert from "node:assert/strict";
import { test } from "node:test";
import { Bone, Group, Quaternion } from "three";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { createMannequin } from "../../public/motion/mannequin.js";
// @ts-ignore
import { describeRig, parseBoneName, resetPose, vrmHumanBoneNodes } from "../../public/motion/rig.js";

test("bone names from common rigs are read as side and part", () => {
  const cases: [string, string, string][] = [
    ["mixamorig:LeftArm", "left", "upperArm"],
    ["mixamorig:RightForeArm", "right", "lowerArm"],
    ["mixamorig:LeftUpLeg", "left", "upperLeg"],
    ["mixamorig:LeftLeg", "left", "lowerLeg"],
    ["mixamorig:RightToeBase", "right", "toes"],
    ["upperarm_l", "left", "upperArm"],
    ["calf_r", "right", "lowerLeg"],
    ["thigh_l", "left", "upperLeg"],
    ["J_Bip_L_UpperArm", "left", "upperArm"],
    ["J_Bip_C_Hips", "", "hips"],
    ["DEF-upper_arm.L", "left", "upperArm"],
    ["Bip01 R Forearm", "right", "lowerArm"],
    ["clavicle_l", "left", "shoulder"],
    ["pelvis", "", "hips"],
    ["neck_01", "", "neck"],
    ["LeftUpperArm", "left", "upperArm"],
  ];
  for (const [name, side, part] of cases) assert.deepEqual(parseBoneName(name), { side, part }, name);
  for (const name of ["LeftHandIndex1", "Spine1", "mixamorig:HeadTop_End", "Armature"]) assert.equal(parseBoneName(name), undefined, name);
});

test("the mannequin is a complete humanoid facing +z", () => {
  const rig = describeRig(createMannequin());
  assert.equal(rig.bones.hips.name, "Hips");
  assert.deepEqual(rig.spine.map((b: Bone) => b.name), ["Spine", "Chest"]);
  assert.ok(rig.forward.z > 0.99 && rig.left.x > 0.99 && rig.up.y > 0.99);
  assert.ok(Math.abs(rig.legLength - 0.82) < 1e-6);
  assert.ok(Math.abs(rig.floor) < 0.005, `floor at ${rig.floor}`);
});

// A bare skeleton with Mixamo's names, turned to face -z like a VRM 0.x model.
function mixamoSkeleton() {
  const make = (name: string, parent: Bone | Group, x: number, y: number, z = 0) => {
    const b = new Bone();
    b.name = name;
    b.position.set(x, y, z);
    parent.add(b);
    return b;
  };
  const root = new Group();
  const hips = make("mixamorig:Hips", root, 0, 1);
  const spine = make("mixamorig:Spine", hips, 0, 0.1);
  const spine1 = make("mixamorig:Spine1", spine, 0, 0.1);
  const spine2 = make("mixamorig:Spine2", spine1, 0, 0.1);
  const neck = make("mixamorig:Neck", spine2, 0, 0.15);
  make("mixamorig:Head", neck, 0, 0.1);
  for (const [side, s] of [["Left", 1], ["Right", -1]] as const) {
    const sh = make(`mixamorig:${side}Shoulder`, spine2, s * 0.05, 0.12);
    const arm = make(`mixamorig:${side}Arm`, sh, s * 0.1, 0);
    const fore = make(`mixamorig:${side}ForeArm`, arm, s * 0.25, 0);
    make(`mixamorig:${side}Hand`, fore, s * 0.25, 0);
    const up = make(`mixamorig:${side}UpLeg`, hips, s * 0.1, -0.05);
    const leg = make(`mixamorig:${side}Leg`, up, 0, -0.45);
    const foot = make(`mixamorig:${side}Foot`, leg, 0, -0.42);
    make(`mixamorig:${side}ToeBase`, foot, 0, -0.06, 0.12);
  }
  root.rotation.y = Math.PI;
  return root;
}

test("a Mixamo skeleton is found, with its three spine bones, and its facing is read from the rest pose", () => {
  const rig = describeRig(mixamoSkeleton());
  assert.deepEqual(rig.spine.map((b: Bone) => b.name), ["mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2"]);
  assert.equal(rig.bones.leftUpperArm.name, "mixamorig:LeftArm");
  assert.equal(rig.bones.leftLowerLeg.name, "mixamorig:LeftLeg");
  assert.ok(rig.forward.z < -0.99, "turned around, it faces -z");
});

test("a skeleton without legs is turned away with a clear message", () => {
  const root = new Group();
  const hips = new Bone();
  hips.name = "Hips";
  root.add(hips);
  assert.throws(() => describeRig(root), /no bone for leftUpperArm/);
  assert.throws(() => describeRig(new Group()), /no skeleton/);
});

test("VRM 1.0 and 0.x human bone lists are both read", () => {
  assert.deepEqual(vrmHumanBoneNodes({ extensions: { VRMC_vrm: { humanoid: { humanBones: { hips: { node: 3 }, leftUpperArm: { node: 7 } } } } } }), { hips: 3, leftUpperArm: 7 });
  assert.deepEqual(vrmHumanBoneNodes({ extensions: { VRM: { humanoid: { humanBones: [{ bone: "hips", node: 1 }, { bone: "head", node: 9 }, { bone: 5 }] } } } }), { hips: 1, head: 9 });
  assert.deepEqual(vrmHumanBoneNodes({}), {});
});

test("resetPose() puts every bone back", () => {
  const model = createMannequin();
  const rig = describeRig(model);
  rig.bones.leftUpperArm.quaternion.set(0, 0, 1, 0);
  rig.bones.hips.position.set(5, 5, 5);
  resetPose(rig);
  assert.ok(rig.bones.leftUpperArm.quaternion.equals(new Quaternion()));
  assert.equal(rig.bones.hips.position.y, 0.95);
});
