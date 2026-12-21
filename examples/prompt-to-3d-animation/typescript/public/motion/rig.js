// Finds the humanoid bones in a character, whatever its rig calls them. A VRM file lists them in its
// extension. Other rigs are matched by name: Mixamo (mixamorig:LeftArm), Unreal (upperarm_l), Blender
// and Rigify (upper_arm.L), VRoid (J_Bip_L_UpperArm), and plain names (LeftUpperArm) all work.
import { Box3, Bone, Quaternion, Vector3 } from "three";

/** @typedef {"hips" | "neck" | "head" | "leftShoulder" | "leftUpperArm" | "leftLowerArm" | "leftHand" | "rightShoulder" | "rightUpperArm" | "rightLowerArm" | "rightHand" | "leftUpperLeg" | "leftLowerLeg" | "leftFoot" | "leftToes" | "rightUpperLeg" | "rightLowerLeg" | "rightFoot" | "rightToes"} BoneName */

/**
 * @typedef {{
 *   bones: Partial<Record<BoneName, Bone>> & { hips: Bone },
 *   spine: Bone[],
 *   all: Bone[],
 *   restLocal: Map<Bone, Quaternion>,
 *   restPosition: Map<Bone, Vector3>,
 *   restWorld: Map<Bone, Quaternion>,
 *   restWorldPosition: Map<Bone, Vector3>,
 *   forward: Vector3, up: Vector3, left: Vector3,
 *   legLength: number, hipHeight: number, floor: number,
 * }} Rig
 *   spine: the bones from the hips to the neck, hips excluded, in order.
 *   rest*: each bone's rotation and position in the pose the character was loaded in.
 *   forward, up, left: the way the character faces in that pose, in world space.
 *   legLength: hip to knee plus knee to ankle. hipHeight: how high the hips are above the feet.
 *   floor: the height of the bottom of the model along `up`, where its soles are.
 */

const REQUIRED = /** @type {const} */ (["hips", "leftUpperArm", "leftLowerArm", "rightUpperArm", "rightLowerArm", "leftUpperLeg", "leftLowerLeg", "leftFoot", "rightUpperLeg", "rightLowerLeg", "rightFoot"]);

// The part names each limb bone goes by once the side and any prefix are taken off.
const PARTS = {
  shoulder: ["shoulder", "clavicle", "collar", "collarbone"],
  upperArm: ["upperarm", "arm", "uparm"],
  lowerArm: ["lowerarm", "forearm", "elbow"],
  hand: ["hand", "wrist"],
  upperLeg: ["upperleg", "upleg", "thigh"],
  lowerLeg: ["lowerleg", "leg", "calf", "shin", "knee"],
  foot: ["foot", "ankle"],
  toes: ["toes", "toe", "toebase", "ball"],
};
const CENTER = { hips: ["hips", "pelvis", "hip"], neck: ["neck", "neck1", "neck01"], head: ["head"] };
// Words that rigs put in front of bone names and that say nothing about the bone.
const JUNK = new Set(["mixamorig", "j", "bip", "bip01", "bip001", "def", "org", "c", "b", "armature", "bone", "jnt", "joint", "sk", "cc", "base"]);

/**
 * Splits a bone name into lowercase words: at separators, and where lowercase meets uppercase.
 * @param {string} name
 */
export function words(name) {
  return name
    .replace(/^mixamorig\d*[:_]?/i, "mixamorig ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Reads a bone name as a side and a part, like "left" and "upperArm".
 * @param {string} name
 * @returns {{ side: "left" | "right" | "", part: string } | undefined}
 */
export function parseBoneName(name) {
  const list = words(name);
  /** @type {"left" | "right" | ""} */
  let side = "";
  const rest = [];
  for (const word of list) {
    if (!side && (word === "left" || word === "l")) side = "left";
    else if (!side && (word === "right" || word === "r")) side = "right";
    else if (!JUNK.has(word)) rest.push(word);
  }
  const key = rest.join("");
  const table = side ? PARTS : CENTER;
  for (const [part, aliases] of Object.entries(table)) {
    if (aliases.includes(key)) return { side, part };
  }
  return undefined;
}

/**
 * Finds the humanoid bones under `root` and records the pose it's in now as the rest pose.
 * @param {import("three").Object3D} root
 * @param {{ vrmHumanBones?: Record<string, import("three").Object3D> }} [hints]
 *   vrmHumanBones: the bones a VRM file names, by VRM bone name, which take priority over names.
 * @returns {Rig}
 */
export function describeRig(root, hints = {}) {
  root.updateMatrixWorld(true);
  /** @type {Bone[]} */
  const all = [];
  root.traverse((node) => {
    if (/** @type {Bone} */ (node).isBone) all.push(/** @type {Bone} */ (node));
  });
  if (!all.length) throw new Error("This model has no skeleton. Use a rigged humanoid GLB or VRM.");

  /** @type {Partial<Record<BoneName, Bone>>} */
  const found = {};
  for (const [name, node] of Object.entries(hints.vrmHumanBones ?? {})) {
    if (/** @type {Bone} */ (node).isBone && isBoneName(name)) found[name] = /** @type {Bone} */ (node);
  }
  for (const bone of all) {
    const parsed = parseBoneName(bone.name);
    if (!parsed) continue;
    const name = /** @type {BoneName} */ (parsed.side ? parsed.side + parsed.part[0].toUpperCase() + parsed.part.slice(1) : parsed.part);
    // The first match wins, which is the one closest to the root, because traverse() goes top down.
    if (isBoneName(name) && !found[name]) found[name] = bone;
  }
  const missing = REQUIRED.filter((name) => !found[name]);
  if (missing.length) {
    throw new Error(`This model's skeleton isn't a humanoid this recipe can read: no bone for ${missing.join(", ")}.`);
  }
  const bones = /** @type {Rig["bones"]} */ (found);

  // The spine is whatever sits between the hips and the neck, or between the hips and the upper arms'
  // common parent when there's no neck.
  const top = bones.neck ?? bones.head ?? commonAncestor(/** @type {Bone} */ (bones.leftUpperArm), /** @type {Bone} */ (bones.rightUpperArm));
  /** @type {Bone[]} */
  const spine = [];
  for (let node = top?.parent; node && node !== bones.hips; node = node.parent) {
    if (/** @type {Bone} */ (node).isBone) spine.unshift(/** @type {Bone} */ (node));
  }
  if (bones.neck === undefined && top && top !== bones.hips && /** @type {Bone} */ (top).isBone) spine.push(/** @type {Bone} */ (top));

  const restLocal = new Map(all.map((bone) => [bone, bone.quaternion.clone()]));
  const restPosition = new Map(all.map((bone) => [bone, bone.position.clone()]));
  const restWorld = new Map(all.map((bone) => [bone, bone.getWorldQuaternion(new Quaternion())]));
  const restWorldPosition = new Map(all.map((bone) => [bone, bone.getWorldPosition(new Vector3())]));
  /** @param {BoneName} name */
  const at = (name) => /** @type {Vector3} */ (restWorldPosition.get(/** @type {Bone} */ (bones[name]))).clone();

  // Which way the character faces: its left side crossed with up.
  const left = at("leftUpperLeg").sub(at("rightUpperLeg")).add(at("leftUpperArm").sub(at("rightUpperArm"))).normalize();
  const shoulders = at("leftUpperArm").add(at("rightUpperArm")).multiplyScalar(0.5);
  const up = shoulders.sub(at("hips")).normalize();
  const forward = new Vector3().crossVectors(left, up).normalize();
  up.crossVectors(forward, left).normalize();

  const legLength = (/** @type {"left" | "right"} */ side) => at(`${side}UpperLeg`).distanceTo(at(`${side}LowerLeg`)) + at(`${side}LowerLeg`).distanceTo(at(`${side}Foot`));
  // The bottom of the model's bounding box along up, which is where the soles are in a standing rest pose.
  const box = new Box3().setFromObject(root);
  let floor = Infinity;
  for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) floor = Math.min(floor, new Vector3(x, y, z).dot(up));
  const sole = Math.min(lowest(bones.leftFoot, bones.leftToes, restWorldPosition, up), lowest(bones.rightFoot, bones.rightToes, restWorldPosition, up));
  return {
    bones,
    spine,
    all,
    restLocal,
    restPosition,
    restWorld,
    restWorldPosition,
    forward,
    up,
    left,
    legLength: (legLength("left") + legLength("right")) / 2,
    hipHeight: at("hips").dot(up) - sole,
    floor: Number.isFinite(floor) ? floor : sole,
  };
}

/**
 * Puts every bone back in the rest pose.
 * @param {Rig} rig
 */
export function resetPose(rig) {
  for (const bone of rig.all) {
    bone.quaternion.copy(/** @type {Quaternion} */ (rig.restLocal.get(bone)));
    bone.position.copy(/** @type {Vector3} */ (rig.restPosition.get(bone)));
  }
}

/**
 * Reads the human bones a VRM file names: VRM 1.0 (VRMC_vrm) and VRM 0.x (VRM) store them differently.
 * @param {any} json  The parsed glTF JSON.
 * @returns {Record<string, number>}  VRM bone name to node index.
 */
export function vrmHumanBoneNodes(json) {
  /** @type {Record<string, number>} */
  const out = {};
  const v1 = json?.extensions?.VRMC_vrm?.humanoid?.humanBones;
  if (v1 && typeof v1 === "object") {
    for (const [name, value] of Object.entries(v1)) if (Number.isInteger(value?.node)) out[name] = value.node;
    return out;
  }
  const v0 = json?.extensions?.VRM?.humanoid?.humanBones;
  if (Array.isArray(v0)) {
    for (const entry of v0) if (typeof entry?.bone === "string" && Number.isInteger(entry?.node)) out[entry.bone] = entry.node;
  }
  return out;
}

/** @param {string} name @returns {name is BoneName} */
function isBoneName(name) {
  return ["hips", "neck", "head", "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand", "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand", "leftUpperLeg", "leftLowerLeg", "leftFoot", "leftToes", "rightUpperLeg", "rightLowerLeg", "rightFoot", "rightToes"].includes(name);
}

/** @param {import("three").Object3D} a @param {import("three").Object3D} b */
function commonAncestor(a, b) {
  const seen = new Set();
  for (let node = a.parent; node; node = node.parent) seen.add(node);
  for (let node = b.parent; node; node = node.parent) if (seen.has(node)) return node;
  return undefined;
}

/**
 * How high the lowest of a foot's joints is, along `up`.
 * @param {Bone | undefined} foot @param {Bone | undefined} toes @param {Map<Bone, Vector3>} positions @param {Vector3} up
 */
function lowest(foot, toes, positions, up) {
  let min = Infinity;
  for (const bone of [foot, toes]) if (bone) min = Math.min(min, /** @type {Vector3} */ (positions.get(bone)).dot(up));
  return min;
}
