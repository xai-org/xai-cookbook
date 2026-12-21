// Builds landmark tracks from a mannequin posed with known rotations, so retargeting can be checked
// against the answer: the same pose put back on a second mannequin.
import { type Bone, Euler, type Object3D, Quaternion, Vector3 } from "three";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { LANDMARK as L } from "../../public/motion/landmarks.js";

export type Pose = Record<string, [number, number, number]>;

export function bone(model: Object3D, name: string): Bone {
  const found = model.getObjectByName(name);
  if (!found) throw new Error(`no bone ${name}`);
  return found as Bone;
}

// Sets local rotations (Euler XYZ, degrees) on named bones, the rest at identity.
export function pose(model: Object3D, angles: Pose, hips = new Vector3(0, 0.95, 0)) {
  model.traverse((node) => {
    if ((node as Bone).isBone) node.quaternion.identity();
  });
  for (const [name, [x, y, z]] of Object.entries(angles)) {
    bone(model, name).quaternion.setFromEuler(new Euler((x * Math.PI) / 180, (y * Math.PI) / 180, (z * Math.PI) / 180));
  }
  bone(model, "Hips").position.copy(hips);
  model.updateMatrixWorld(true);
}

// The 33 landmarks MediaPipe would report for the posed mannequin, in world space.
export function landmarks(model: Object3D): Vector3[] {
  const at = (name: string, local = new Vector3()) => bone(model, name).localToWorld(local.clone());
  const points: Vector3[] = Array.from({ length: 33 }, () => new Vector3());
  points[L.nose] = at("Head", new Vector3(0, 0.08, 0.1));
  points[L.leftEar] = at("Head", new Vector3(0.08, 0.1, 0));
  points[L.rightEar] = at("Head", new Vector3(-0.08, 0.1, 0));
  for (const [side, sign] of [["left", 1], ["right", -1]] as const) {
    const S = side === "left" ? "Left" : "Right";
    points[L[`${side}Shoulder`]] = at(`${S}UpperArm`);
    points[L[`${side}Elbow`]] = at(`${S}LowerArm`);
    points[L[`${side}Wrist`]] = at(`${S}Hand`);
    // Knuckles: along the hand, with the index side toward the front in the rest pose.
    points[L[`${side}Index`]] = at(`${S}Hand`, new Vector3(sign * 0.09, 0, 0.035));
    points[L[`${side}Pinky`]] = at(`${S}Hand`, new Vector3(sign * 0.09, 0, -0.035));
    points[L[`${side}Hip`]] = at(`${S}UpperLeg`);
    points[L[`${side}Knee`]] = at(`${S}LowerLeg`);
    points[L[`${side}Ankle`]] = at(`${S}Foot`);
    points[L[`${side}Heel`]] = at(`${S}Foot`, new Vector3(0, -0.07, -0.05));
    // The tip of the toes, on the sole: the mannequin's toe block ends 9 cm past the ball of the foot.
    points[L[`${side}Toe`]] = at(`${S}Toes`, new Vector3(0, -0.02, 0.08));
  }
  return points;
}

// A Track (what prepareTrack returns) straight from world-space poses, for retargeting tests.
export function trackFrom(frames: Vector3[][], fps = 30) {
  const joints = frames.map((points) => {
    const hip = points[L.leftHip].clone().add(points[L.rightHip]).multiplyScalar(0.5);
    return points.map((p) => p.clone().sub(hip));
  });
  const root = frames.map((points) => points[L.leftHip].clone().add(points[L.rightHip]).multiplyScalar(0.5));
  const n = frames.length;
  return { fps, n, aspect: 16 / 9, vfov: 40, joints, root, found: Array(n).fill(true), fullBody: Array(n).fill(true), valid: Array(n).fill(true) };
}

export const LEVEL = { rotation: new Quaternion(), offset: new Vector3() };

export function angleBetween(a: Quaternion, b: Quaternion): number {
  return (2 * Math.acos(Math.min(1, Math.abs(a.dot(b)))) * 180) / Math.PI;
}
