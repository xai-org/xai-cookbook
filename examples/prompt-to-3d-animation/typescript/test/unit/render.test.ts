import assert from "node:assert/strict";
import { test } from "node:test";
import { Vector3 } from "three";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { createMannequin } from "../../public/motion/mannequin.js";
// @ts-ignore
import { cameraSide } from "../../public/motion/render.js";
// @ts-ignore
import { describeRig } from "../../public/motion/rig.js";

const UP = new Vector3(0, 1, 0);
// A body at the origin facing +z (left is +x), the glTF convention.
const LEFT = new Vector3(0.2, 1, 0);
const RIGHT = new Vector3(-0.2, 1, 0);

test("cameraSide reads which side of a body faces the camera", () => {
  assert.equal(cameraSide(new Vector3(0, 1, 3), LEFT, RIGHT, UP), "facing the camera");
  assert.equal(cameraSide(new Vector3(0, 1, -3), LEFT, RIGHT, UP), "back to the camera");
  assert.equal(cameraSide(new Vector3(3, 1, 0), LEFT, RIGHT, UP), "left side nearer");
  assert.equal(cameraSide(new Vector3(-3, 1, 0), LEFT, RIGHT, UP), "right side nearer");
  // The camera this many degrees round to the body's left.
  const round = (degrees: number) => cameraSide(new Vector3(3 * Math.sin((degrees * Math.PI) / 180), 1, 3 * Math.cos((degrees * Math.PI) / 180)), LEFT, RIGHT, UP);
  assert.equal(round(15), "facing the camera");
  assert.equal(round(30), "facing the camera at an angle, left side nearer");
  assert.equal(round(-45), "facing the camera at an angle, right side nearer");
  assert.equal(round(70), "left side nearer");
  assert.equal(round(135), "back to the camera at an angle, left side nearer");
  assert.equal(round(170), "back to the camera");
});

test("cameraSide agrees with the bundled mannequin's own left and right", () => {
  const model = createMannequin();
  model.updateMatrixWorld(true);
  const rig = describeRig(model);
  const at = (name: string) => rig.bones[name].getWorldPosition(new Vector3());
  const left = at("leftUpperArm").add(at("leftUpperLeg")).multiplyScalar(0.5);
  const right = at("rightUpperArm").add(at("rightUpperLeg")).multiplyScalar(0.5);
  const center = left.clone().add(right).multiplyScalar(0.5);
  const from = (direction: Vector3) => center.clone().addScaledVector(direction, 4);
  assert.equal(cameraSide(from(rig.forward), left, right, UP), "facing the camera");
  assert.equal(cameraSide(from(rig.left), left, right, UP), "left side nearer");
  assert.equal(cameraSide(from(rig.left.clone().negate()), left, right, UP), "right side nearer");
  assert.equal(cameraSide(from(rig.forward.clone().negate()), left, right, UP), "back to the camera");
});
