// Renders the animated character from the camera that filmed the clip, so a frame of the video and the
// same frame of the animation can be laid side by side: for a person to look at, and for Grok to judge.
import { AmbientLight, CircleGeometry, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Scene, Vector3, WebGLRenderer } from "three";
import { applyFrame } from "./retarget.js";

/**
 * @typedef {ReturnType<typeof import("./solve.js").solveMotion>} Solved
 * @typedef {"left side nearer" | "right side nearer" | "facing the camera" | "back to the camera"
 *   | `${"facing" | "back to"} the camera at an angle, ${"left" | "right"} side nearer`} CameraSide
 * @typedef {{ time: number, video: HTMLCanvasElement, render: HTMLCanvasElement, side?: CameraSide }} Pair
 *   side: how the character stands toward the camera in that frame, measured in the 3D scene.
 */

/**
 * How a body stands toward the camera, from its left-right axis: within 20 degrees of facing it or of having
 * its back to it, side-on past 60, and at an angle in between. In a side view a vision model can't reliably
 * tell the near arm from the far one, so this is written on each render for the judge. The judge believes
 * the words, so they have to be right: when a body 30 degrees round was called "facing the camera", it said
 * the mannequin faced the wrong way.
 * @param {Vector3} camera  The camera's position.
 * @param {Vector3} left  A point on the body's left (say, between the left shoulder and hip).
 * @param {Vector3} right  The same point on its right.
 * @param {Vector3} up  The world's up.
 * @returns {CameraSide}
 */
export function cameraSide(camera, left, right, up) {
  const across = left.clone().sub(right).normalize();
  const center = left.clone().add(right).multiplyScalar(0.5);
  const view = center.sub(camera).normalize();
  const leftAway = across.dot(view);
  const near = leftAway > 0 ? "right" : "left";
  if (Math.abs(leftAway) > Math.sin((60 * Math.PI) / 180)) return `${near} side nearer`;
  // Facing is left crossed with up, the same convention as describeRig().
  const forward = new Vector3().crossVectors(across, up);
  const facing = forward.dot(view) < 0 ? "facing" : "back to";
  return Math.abs(leftAway) > Math.sin((20 * Math.PI) / 180) ? `${facing} the camera at an angle, ${near} side nearer` : `${facing} the camera`;
}

/** The backdrop's color, and how far behind the character it stands, in meters. */
const WALL = { color: 0xe8ebee, behind: 1.5 };

/**
 * The wall the floor runs up to, as in the room that was filmed. Without one the floor goes on to the horizon,
 * halfway up the picture, and someone upside down in the air looks like they're lying on it.
 * @param {PerspectiveCamera} camera @param {Vector3[]} people  Where the person is in each frame shown.
 */
function backdrop(camera, people) {
  const away = camera.getWorldDirection(new Vector3()).setY(0).normalize();
  const farthest = people.reduce((a, b) => (b.dot(away) > a.dot(away) ? b : a));
  const wall = new Mesh(new PlaneGeometry(40, 20), new MeshBasicMaterial({ color: WALL.color }));
  wall.position.copy(farthest).addScaledVector(away, WALL.behind).setY(0);
  wall.lookAt(wall.position.clone().sub(away));
  return wall;
}

/** A patch of shade on the floor under the character, which shows how high off it they are. */
function shade() {
  const patch = new Mesh(new CircleGeometry(0.3, 32), new MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18 }));
  patch.rotation.x = -Math.PI / 2;
  return patch;
}

/**
 * A scene with soft light and a floor, holding the character scaled to the performer's size, so it lines
 * up with the person in the video when seen from the video's camera.
 * @param {import("three").Object3D} model
 * @param {number} scale  The character's leg length over the performer's.
 */
export function matchingScene(model, scale) {
  const scene = new Scene();
  scene.add(new HemisphereLight(0xffffff, 0x8d8d8d, 1.6));
  scene.add(new AmbientLight(0xffffff, 0.4));
  const sun = new DirectionalLight(0xffffff, 2.2);
  sun.position.set(2, 4, 3);
  scene.add(sun);
  const floor = new Mesh(new PlaneGeometry(40, 40), new MeshStandardMaterial({ color: 0xbfc4c9, roughness: 1 }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.002;
  scene.add(floor);
  const holder = new Group();
  holder.scale.setScalar(1 / scale);
  holder.add(model);
  scene.add(holder);
  return { scene, holder };
}

/**
 * The video's camera, placed in the stage: the stage transform took camera space to the stage, so the
 * camera, which sat at the origin looking down -z, is now at the transform's offset and turned by it.
 * @param {Solved["stage"]} stage @param {number} vfov @param {number} aspect
 */
export function videoCamera(stage, vfov, aspect) {
  const camera = new PerspectiveCamera(vfov, aspect, 0.05, 100);
  camera.position.copy(stage.offset);
  camera.quaternion.copy(stage.rotation);
  camera.updateMatrixWorld(true);
  return camera;
}

/**
 * Renders the character at the given frames from the video's camera, next to the same frames of the
 * video. Both are cropped to the same rectangle around the person, so the body fills the pair: in the whole
 * frame it's often a quarter of the width, too small to tell a near leg from a far one.
 * @param {{ solved: Solved, model: import("three").Object3D, videoUrl: string, frames: number[],
 *   width?: number, captureStart?: number, signal?: AbortSignal }} options
 *   frames: frame indices into the motion. captureStart: where the capture began in the video, in seconds.
 * @returns {Promise<Pair[]>}
 */
export async function renderPairs({ solved, model, videoUrl, frames, width = 480, captureStart = 0, signal }) {
  const { track, stage, rig, motion } = solved;
  const crop = cropAround(track, frames.map((i) => (solved.report.loop?.from ?? 0) + i));
  const height = Math.round((width * crop.height) / (crop.width * track.aspect));
  const renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.setClearColor(WALL.color);
  const { scene, holder } = matchingScene(model, motion.scale);
  // The holder scales the character back to the performer's size, so the stage is in the performer's
  // meters and the camera stays where the stage transform put it.
  const camera = videoCamera(stage, track.vfov, track.aspect);
  // The full view's size sets the camera's aspect too, so it's given in frame heights.
  camera.setViewOffset(track.aspect, 1, crop.x * track.aspect, crop.y, crop.width * track.aspect, crop.height);
  const from = solved.report.loop?.from ?? 0;
  const under = shade();
  scene.add(under, backdrop(camera, frames.map((i) => performerHips(solved, from + i))));

  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  await new Promise((resolve, reject) => {
    video.addEventListener("loadeddata", resolve, { once: true });
    video.addEventListener("error", () => reject(new Error("The clip couldn't be loaded for comparison.")), { once: true });
    video.src = videoUrl;
  });

  /** @type {Pair[]} */
  const pairs = [];
  try {
    for (const i of frames) {
      signal?.throwIfAborted();
      const time = captureStart + (solved.report.loop ? solved.report.loop.from + i : i) / motion.fps;
      await new Promise((resolve) => {
        video.addEventListener("seeked", resolve, { once: true });
        video.currentTime = time + 0.5 / motion.fps;
      });
      const still = document.createElement("canvas");
      still.width = width;
      still.height = height;
      /** @type {CanvasRenderingContext2D} */ (still.getContext("2d")).drawImage(video, crop.x * video.videoWidth, crop.y * video.videoHeight, crop.width * video.videoWidth, crop.height * video.videoHeight, 0, 0, width, height);

      applyFrame(motion, rig, i);
      if (solved.root) solved.root.bone.position.fromArray(solved.root.positions, i * 3);
      // Stand the character where the person is in this frame. Foot locking turns steps into travel, so
      // someone walking on the spot sends the character across the floor: right for a game, but the
      // comparison is of poses, and it's harder between bodies in different places.
      holder.position.set(0, 0, 0);
      holder.updateMatrixWorld(true);
      const person = performerHips(solved, from + i);
      const hips = rig.bones.hips.getWorldPosition(new Vector3());
      holder.position.set(person.x - hips.x, 0, person.z - hips.z);
      under.position.set(person.x, 0, person.z);
      holder.updateMatrixWorld(true);
      const side = sideOf(rig, camera);
      renderer.render(scene, camera);
      const shot = document.createElement("canvas");
      shot.width = width;
      shot.height = height;
      /** @type {CanvasRenderingContext2D} */ (shot.getContext("2d")).drawImage(renderer.domElement, 0, 0);
      pairs.push({ time, video: still, render: shot, side });
    }
  } finally {
    renderer.dispose();
    renderer.forceContextLoss();
    holder.remove(model);
    video.removeAttribute("src");
    video.load();
  }
  return pairs;
}

/**
 * The part of the picture that holds the person in all the given frames, with room around them, as
 * fractions of the frame.
 * @param {Solved["track"]} track @param {number[]} frames  Frames of the video.
 */
export function cropAround(track, frames) {
  const f = 0.5 / Math.tan(((track.vfov / 2) * Math.PI) / 180);
  const points = frames.flatMap((i) => track.joints[Math.min(track.n - 1, i)].map((p) => p.clone().add(track.root[Math.min(track.n - 1, i)])));
  const xs = points.map((p) => 0.5 + (f * p.x) / -p.z / track.aspect);
  const ys = points.map((p) => 0.5 - (f * p.y) / -p.z);
  /** @param {number} low @param {number} high @param {number} room @param {number} least */
  const span = (low, high, room, least) => {
    const size = Math.max(least, high - low + 2 * room);
    const start = Math.min(1 - Math.min(1, size), Math.max(0, (low + high - size) / 2));
    return [start, Math.min(1, size)];
  };
  // More room above than the joints need: the top of the head is above the ears.
  const [y, height] = span(Math.min(...ys) - 0.06, Math.max(...ys), 0.05, 0.4);
  // Never narrower than half its height in pixels, so an upright body doesn't make a sliver.
  const [x, width] = span(Math.min(...xs), Math.max(...xs), 0.04, (0.75 * height) / track.aspect);
  return { x, y, width, height };
}

/**
 * Where the middle of the person's hips is on the stage, in the performer's meters.
 * @param {Pick<Solved, "track" | "stage">} solved @param {number} frame  A frame of the video.
 */
export function performerHips({ track, stage }, frame) {
  return track.root[Math.min(track.n - 1, frame)].clone().applyQuaternion(stage.rotation).add(stage.offset);
}

/**
 * @param {import("./rig.js").Rig} rig @param {PerspectiveCamera} camera
 * @returns {CameraSide | undefined}
 */
function sideOf(rig, camera) {
  const { bones } = rig;
  if (!bones.leftUpperArm || !bones.rightUpperArm || !bones.leftUpperLeg || !bones.rightUpperLeg) return undefined;
  /** @param {import("three").Bone} a @param {import("three").Bone} b */
  const mid = (a, b) => a.getWorldPosition(new Vector3()).add(b.getWorldPosition(new Vector3())).multiplyScalar(0.5);
  return cameraSide(camera.position, mid(bones.leftUpperArm, bones.leftUpperLeg), mid(bones.rightUpperArm, bones.rightUpperLeg), new Vector3(0, 1, 0));
}

/**
 * Lays pairs out in a grid, video on the left of each pair and the character on the right, with the time
 * on each and, over the character, which side of it is nearer the camera. This is the image Grok compares.
 * @param {Pair[]} pairs @param {number} [columns]
 */
export function contactSheet(pairs, columns = 2) {
  const w = pairs[0].video.width;
  const h = pairs[0].video.height;
  const gap = 8;
  const label = 22;
  const rows = Math.ceil(pairs.length / columns);
  const canvas = document.createElement("canvas");
  canvas.width = columns * (2 * w + gap) + (columns - 1) * gap * 2;
  canvas.height = rows * (h + label + gap);
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = "600 15px system-ui, sans-serif";
  ctx.fillStyle = "#1f2328";
  pairs.forEach((pair, k) => {
    const x = (k % columns) * (2 * w + gap * 3);
    const y = Math.floor(k / columns) * (h + label + gap);
    ctx.fillText(`#${k + 1}  ${pair.time.toFixed(2)} s   video`, x + 4, y + 16);
    ctx.fillText(pair.side ? `3D, ${pair.side}` : "3D", x + w + gap + 4, y + 16);
    ctx.drawImage(pair.video, x, y + label);
    ctx.drawImage(pair.render, x + w + gap, y + label);
  });
  return canvas;
}

/**
 * Evenly spaced frames across a motion, skipping the very first and last.
 * @param {number} n @param {number} count
 */
export function sampleFrames(n, count) {
  return Array.from({ length: count }, (_, k) => Math.min(n - 1, Math.round(((k + 0.5) * n) / count)));
}
