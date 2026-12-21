// Turns a solved motion into files: a three.js AnimationClip, an animated GLB with the character, and a
// BVH of the mannequin's skeleton.
import { AnimationClip, Euler, Quaternion, QuaternionKeyframeTrack, VectorKeyframeTrack } from "three";

/**
 * @typedef {import("./retarget.js").Motion} Motion
 * @typedef {{ bone: import("three").Bone, positions: Float32Array } | null} RootTrack
 */

/**
 * An AnimationClip named after the move: a quaternion track for every bone that moves, a position track
 * for the hips, and one for the root bone when the travel was moved there.
 * @param {Motion} motion @param {import("./rig.js").Rig} rig @param {RootTrack} root @param {string} name
 */
export function toClip(motion, rig, root, name) {
  const times = Float32Array.from({ length: motion.n }, (_, i) => i / motion.fps);
  const tracks = motion.bones.map((bone, k) => new QuaternionKeyframeTrack(`${bone.name}.quaternion`, times, motion.rotations[k]));
  tracks.push(new VectorKeyframeTrack(`${rig.bones.hips.name}.position`, times, motion.hips));
  if (root) tracks.push(new VectorKeyframeTrack(`${root.bone.name}.position`, times, root.positions));
  return new AnimationClip(clipName(name), (motion.n - 1) / motion.fps, tracks);
}

/**
 * A clip name from the move: letters, digits, spaces, and dashes, at most 48 characters.
 * @param {string} name
 */
export function clipName(name) {
  return name.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 48) || "Move";
}

/**
 * Writes the character and its animation as a binary glTF.
 * @param {import("three").Object3D} model @param {AnimationClip} clip
 * @returns {Promise<ArrayBuffer>}
 */
export async function toGLB(model, clip) {
  const { GLTFExporter } = await import("three/addons/exporters/GLTFExporter.js");
  const result = await new GLTFExporter().parseAsync(model, { binary: true, animations: [clip], onlyVisible: false });
  return /** @type {ArrayBuffer} */ (result);
}

/**
 * Writes the motion on the mannequin as BVH, the plain-text format most animation tools import. Every
 * mannequin bone has the identity as its rest rotation, so each joint's offset is just its rest position,
 * in centimeters, and its channels are its rotation as Euler angles in degrees.
 *
 * Euler angles lock up when the middle one of the three reaches 90 degrees: the other two then swing
 * wildly from frame to frame, and a tool that interpolates the channels spins the joint. So each joint
 * puts its biggest bends on the outside. The arms (bone along X) use Z, X, Y, with the twist in the
 * middle. Everything else (bone along Y: hips, spine, neck, head, legs, feet) uses Y, Z, X, with the side
 * bend in the middle, so a knee bent past 90, a hip in a tuck, or the hips going round in a flip stay
 * clear of the lock. A joint whose channels still jump, like an upper arm raised and twisted past 90 in a
 * dance, takes whichever of the six orders jumps least in this clip; each joint in a BVH states its own. On
 * top of that the angles are kept continuous from frame to frame (see unwrapEuler).
 *
 * A looped motion ends on its first frame again; that last frame is left out of the BVH, because BVH
 * players loop over the frames as they are and would show the start pose twice.
 * @param {Motion} motion @param {import("./rig.js").Rig} rig @param {RootTrack} root
 * @param {{ looped?: boolean }} [options]
 */
export function toBVH(motion, rig, root, options = {}) {
  const frames = options.looped ? motion.n - 1 : motion.n;
  const hips = rig.bones.hips;
  const moving = new Map(motion.bones.map((bone, k) => [bone, motion.rotations[k]]));
  for (const bone of rig.all) {
    if (!rig.restLocal.get(bone)?.equals(new Quaternion())) {
      throw new Error("BVH export needs a skeleton whose rest rotations are all zero, like the mannequin's.");
    }
  }
  const arms = new Set(
    /** @type {const} */ (["leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand", "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand"])
      .map((name) => rig.bones[name])
      .filter(Boolean),
  );
  /** @type {{ bone: import("three").Bone, angles: [number, number, number][] }[]} */
  const joints = [];
  const lines = ["HIERARCHY"];
  const cm = (/** @type {number} */ v) => (v * 100).toFixed(4);
  /** @param {import("three").Bone} bone @param {number} depth @param {boolean} inArm */
  const write = (bone, depth, inArm) => {
    const pad = "  ".repeat(depth);
    const p = /** @type {import("three").Vector3} */ (rig.restPosition.get(bone));
    const arm = inArm || arms.has(bone);
    const { order, angles } = calmestOrder(moving.get(bone), frames, arm ? "ZXY" : "YZX");
    const rotation = [...order].map((axis) => `${axis}rotation`).join(" ");
    lines.push(`${pad}${depth === 0 ? "ROOT" : "JOINT"} ${bone.name}`, `${pad}{`);
    lines.push(`${pad}  OFFSET ${cm(p.x)} ${cm(p.y)} ${cm(p.z)}`);
    lines.push(depth === 0 ? `${pad}  CHANNELS 6 Xposition Yposition Zposition ${rotation}` : `${pad}  CHANNELS 3 ${rotation}`);
    joints.push({ bone, angles });
    const children = /** @type {import("three").Bone[]} */ (bone.children.filter((c) => /** @type {import("three").Bone} */ (c).isBone));
    if (children.length) for (const child of children) write(child, depth + 1, arm);
    else lines.push(`${pad}  End Site`, `${pad}  {`, `${pad}    OFFSET 0.0000 ${cm(0.05)} 0.0000`, `${pad}  }`);
    lines.push(`${pad}}`);
  };
  write(hips, 0, false);
  lines.push("MOTION", `Frames: ${frames}`, `Frame Time: ${(1 / motion.fps).toFixed(6)}`);
  for (let i = 0; i < frames; i++) {
    const values = [];
    // The BVH root is the hips, so the root bone's travel is added back to the hips' position.
    const x = motion.hips[i * 3] + (root ? root.positions[i * 3] : 0);
    const y = motion.hips[i * 3 + 1];
    const z = motion.hips[i * 3 + 2] + (root ? root.positions[i * 3 + 2] : 0);
    values.push(cm(x), cm(y), cm(z));
    for (const { angles } of joints) values.push(...angles[i].map((v) => v.toFixed(4)));
    lines.push(values.join(" "));
  }
  return `${lines.join("\n")}\n`;
}

/** @typedef {"XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX"} EulerOrder */

/** A step between frames, in degrees, that a joint's usual order may have. A fast punch stays under it. */
const CALM = 45;

/**
 * A joint's rotations as Euler angles, one per frame, in the order that suits them: the usual one unless its
 * channels jump, and then the one of the six whose biggest step between two frames is smallest.
 * @param {ArrayLike<number> | undefined} track  Quaternions, or nothing for a joint that doesn't move.
 * @param {number} frames @param {EulerOrder} usual
 * @returns {{ order: EulerOrder, angles: [number, number, number][], step: number }}
 */
export function calmestOrder(track, frames, usual) {
  const q = new Quaternion();
  const e = new Euler();
  const read = (/** @type {EulerOrder} */ order) => {
    /** @type {[number, number, number][]} */
    const angles = [];
    let step = 0;
    for (let i = 0; i < frames; i++) {
      if (track) q.fromArray(track, i * 4);
      e.setFromQuaternion(q, order);
      const raw = /** @type {[number, number, number]} */ ([...order].map((axis) => (e[/** @type {"x" | "y" | "z"} */ (axis.toLowerCase())] * 180) / Math.PI));
      const now = unwrapEuler(raw, angles[i - 1]);
      if (i > 0) step = Math.max(step, ...now.map((v, k) => Math.abs(v - angles[i - 1][k])));
      angles.push(now);
    }
    return { order, angles, step };
  };
  const first = read(usual);
  if (first.step <= CALM) return first;
  const others = /** @type {EulerOrder[]} */ (["XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX"]).map(read);
  return others.reduce((best, one) => (one.step < best.step ? one : best), first);
}

/**
 * Euler angles for a rotation, in channel order (first, middle, last, in degrees), chosen to be as close
 * as possible to the previous frame's. One rotation has many: each angle can gain a multiple of 360, and
 * (first + 180, 180 - middle, last + 180) is the same rotation as (first, middle, last). Converting each
 * frame on its own always returns the middle angle between -90 and 90 and the others between -180 and
 * 180, so a joint that turns past 180 or whose middle angle passes 90 jumps between them from one frame to
 * the next (a live backflip's knee went -174, +168, +26), and a tool that interpolates the channels spins
 * the joint the long way round. Picking the nearest equivalent every frame keeps the channels continuous.
 * @param {[number, number, number]} angles  As converted, in degrees
 * @param {[number, number, number]} [previous]  The previous frame's, already unwrapped
 * @returns {[number, number, number]}
 */
export function unwrapEuler(angles, previous) {
  if (!previous) return angles;
  const [a, b, c] = angles;
  const near = (/** @type {number} */ v, /** @type {number} */ to) => v + 360 * Math.round((to - v) / 360);
  /** @type {[number, number, number][]} */
  const options = [
    [a, b, c],
    [a + 180, 180 - b, c + 180],
  ].map(([x, y, z]) => [near(x, previous[0]), near(y, previous[1]), near(z, previous[2])]);
  const distance = (/** @type {[number, number, number]} */ v) => Math.abs(v[0] - previous[0]) + Math.abs(v[1] - previous[1]) + Math.abs(v[2] - previous[2]);
  return distance(options[1]) < distance(options[0]) ? options[1] : options[0];
}
