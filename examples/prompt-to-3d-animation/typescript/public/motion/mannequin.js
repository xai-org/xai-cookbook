// The bundled character: a jointed mannequin like the wooden ones artists pose, built from code so it
// ships with no asset license to track. It's 1.75 m tall, stands in a T-pose facing +z, and its bones
// use the plain humanoid names (Hips, LeftUpperArm, ...) that game engines map automatically. The left
// side is tinted blue and the right side orange, so a swapped arm or leg is easy to spot.
import { Bone, BufferAttribute, BufferGeometry, CapsuleGeometry, Color, Group, Matrix4, MeshStandardMaterial, Quaternion, Skeleton, SkinnedMesh, SphereGeometry, BoxGeometry, Vector3 } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

/** Bone, parent, and offset from the parent in meters. Every bone's rest rotation is the identity. */
export const MANNEQUIN_BONES = /** @type {const} */ ([
  ["Root", null, [0, 0, 0]],
  ["Hips", "Root", [0, 0.95, 0]],
  ["Spine", "Hips", [0, 0.11, 0]],
  ["Chest", "Spine", [0, 0.16, -0.01]],
  ["Neck", "Chest", [0, 0.21, 0.0]],
  ["Head", "Neck", [0, 0.1, 0.01]],
  ["LeftShoulder", "Chest", [0.035, 0.17, 0]],
  ["LeftUpperArm", "LeftShoulder", [0.145, 0, 0]],
  ["LeftLowerArm", "LeftUpperArm", [0.28, 0, 0]],
  ["LeftHand", "LeftLowerArm", [0.25, 0, 0]],
  ["RightShoulder", "Chest", [-0.035, 0.17, 0]],
  ["RightUpperArm", "RightShoulder", [-0.145, 0, 0]],
  ["RightLowerArm", "RightUpperArm", [-0.28, 0, 0]],
  ["RightHand", "RightLowerArm", [-0.25, 0, 0]],
  ["LeftUpperLeg", "Hips", [0.09, -0.05, 0]],
  ["LeftLowerLeg", "LeftUpperLeg", [0, -0.42, 0]],
  ["LeftFoot", "LeftLowerLeg", [0, -0.4, 0]],
  ["LeftToes", "LeftFoot", [0, -0.06, 0.13]],
  ["RightUpperLeg", "Hips", [-0.09, -0.05, 0]],
  ["RightLowerLeg", "RightUpperLeg", [0, -0.42, 0]],
  ["RightFoot", "RightLowerLeg", [0, -0.4, 0]],
  ["RightToes", "RightFoot", [0, -0.06, 0.13]],
]);

const BODY = new Color("#d9c7a8");
const JOINT = new Color("#6b5b4b");
const LEFT = new Color("#8fb3e0");
const RIGHT = new Color("#e6a77a");
const FACE = new Color("#3d3d3d");

/**
 * Builds the mannequin. Returns a group holding the skinned mesh and its root bone.
 * @returns {Group}
 */
export function createMannequin() {
  /** @type {Map<string, Bone>} */
  const bones = new Map();
  /** @type {Map<string, Vector3>} */
  const world = new Map();
  for (const [name, parent, offset] of MANNEQUIN_BONES) {
    const bone = new Bone();
    bone.name = name;
    bone.position.set(offset[0], offset[1], offset[2]);
    if (parent) /** @type {Bone} */ (bones.get(parent)).add(bone);
    bones.set(name, bone);
    world.set(name, new Vector3(...offset).add(parent ? /** @type {Vector3} */ (world.get(parent)) : new Vector3()));
  }
  const list = [...bones.values()];
  const index = (/** @type {string} */ name) => list.findIndex((bone) => bone.name === name);
  const at = (/** @type {string} */ name) => /** @type {Vector3} */ (world.get(name)).clone();

  /** @type {BufferGeometry[]} */
  const parts = [];
  /**
   * Adds a piece of the body, rigidly attached to one bone.
   * @param {BufferGeometry} geometry  Already placed in model space.
   * @param {string} bone
   * @param {Color} color
   */
  const add = (geometry, bone, color) => {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    g.deleteAttribute("uv");
    const count = g.getAttribute("position").count;
    const skinIndex = new Uint16Array(count * 4);
    const skinWeight = new Float32Array(count * 4);
    const colors = new Float32Array(count * 3);
    const i = index(bone);
    for (let v = 0; v < count; v++) {
      skinIndex[v * 4] = i;
      skinWeight[v * 4] = 1;
      colors.set([color.r, color.g, color.b], v * 3);
    }
    g.setAttribute("skinIndex", new BufferAttribute(skinIndex, 4));
    g.setAttribute("skinWeight", new BufferAttribute(skinWeight, 4));
    g.setAttribute("color", new BufferAttribute(colors, 3));
    parts.push(g);
  };

  /**
   * A capsule from a to b with the given radius, scaled across its width by `flat` (x) and `deep` (z).
   * @param {Vector3} a @param {Vector3} b @param {number} radius @param {number} [flat] @param {number} [deep]
   */
  const segment = (a, b, radius, flat = 1, deep = 1) => {
    const length = Math.max(0.001, a.distanceTo(b) - radius * 2);
    const g = new CapsuleGeometry(radius, length, 6, 14);
    g.scale(flat, 1, deep);
    const dir = b.clone().sub(a).normalize();
    g.applyQuaternion(new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), dir));
    g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
    return g;
  };
  /** @param {Vector3} p @param {number} r @param {[number, number, number]} [s] */
  const ball = (p, r, s = [1, 1, 1]) => {
    const g = new SphereGeometry(r, 16, 12);
    g.scale(...s);
    g.translate(p.x, p.y, p.z);
    return g;
  };

  // Torso: pelvis, belly, and chest, each on its own bone so the spine bends.
  add(ball(at("Hips").add(new Vector3(0, -0.02, 0)), 0.15, [1.05, 0.7, 0.75]), "Hips", BODY);
  add(ball(at("Spine").add(new Vector3(0, 0.07, 0)), 0.12, [1.05, 0.9, 0.75]), "Spine", BODY);
  add(ball(at("Chest").add(new Vector3(0, 0.09, 0.01)), 0.17, [1.05, 0.85, 0.66]), "Chest", BODY);
  add(segment(at("Neck"), at("Head"), 0.045), "Neck", BODY);
  // Head, with a dark visor on the face so it's clear which way the head turns.
  add(ball(at("Head").add(new Vector3(0, 0.1, 0)), 0.105, [0.85, 1.05, 0.95]), "Head", BODY);
  add(new BoxGeometry(0.13, 0.04, 0.03).translate(0, at("Head").y + 0.12, 0.085), "Head", FACE);

  for (const side of ["Left", "Right"]) {
    const tint = side === "Left" ? LEFT : RIGHT;
    const sign = side === "Left" ? 1 : -1;
    add(segment(at(`${side}Shoulder`), at(`${side}UpperArm`), 0.05), `${side}Shoulder`, BODY);
    add(ball(at(`${side}UpperArm`), 0.055), `${side}UpperArm`, JOINT);
    add(segment(at(`${side}UpperArm`), at(`${side}LowerArm`), 0.05), `${side}UpperArm`, tint);
    add(ball(at(`${side}LowerArm`), 0.042), `${side}LowerArm`, JOINT);
    add(segment(at(`${side}LowerArm`), at(`${side}Hand`), 0.04), `${side}LowerArm`, tint);
    add(ball(at(`${side}Hand`), 0.032), `${side}Hand`, JOINT);
    // A flat hand with the palm down and a thumb toward the front, so the hand's twist shows.
    add(ball(at(`${side}Hand`).add(new Vector3(sign * 0.09, 0, 0)), 0.075, [1, 0.32, 0.6]), `${side}Hand`, tint);
    add(ball(at(`${side}Hand`).add(new Vector3(sign * 0.05, -0.005, 0.055)), 0.03, [1.4, 0.5, 0.6]), `${side}Hand`, tint);

    add(ball(at(`${side}UpperLeg`), 0.075), `${side}UpperLeg`, JOINT);
    add(segment(at(`${side}UpperLeg`), at(`${side}LowerLeg`), 0.075), `${side}UpperLeg`, tint);
    add(ball(at(`${side}LowerLeg`), 0.058), `${side}LowerLeg`, JOINT);
    add(segment(at(`${side}LowerLeg`), at(`${side}Foot`), 0.055), `${side}LowerLeg`, tint);
    add(ball(at(`${side}Foot`), 0.045), `${side}Foot`, JOINT);
    // The foot from heel to ball, and the toes, with the sole at the ground.
    const ankle = at(`${side}Foot`);
    add(new BoxGeometry(0.095, 0.07, 0.2).translate(ankle.x, 0.035, ankle.z + 0.045), `${side}Foot`, tint);
    add(new BoxGeometry(0.09, 0.045, 0.08).translate(ankle.x, 0.0225, ankle.z + 0.18), `${side}Toes`, tint);
  }

  const geometry = /** @type {BufferGeometry} */ (mergeGeometries(parts));
  geometry.computeVertexNormals();
  const material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0 });
  const mesh = new SkinnedMesh(geometry, material);
  mesh.name = "Mannequin";
  const root = /** @type {Bone} */ (bones.get("Root"));
  mesh.add(root);
  // The skeleton works out each bone's bind matrix from where the bone is now, so place them first.
  mesh.updateMatrixWorld(true);
  mesh.bind(new Skeleton(list), new Matrix4());
  mesh.frustumCulled = false;
  const group = new Group();
  group.name = "Mannequin";
  group.add(mesh);
  return group;
}
