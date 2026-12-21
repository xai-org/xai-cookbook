// Turns the raw landmarks from MediaPipe into a clean track of 3D joint positions.
//
// MediaPipe gives two sets of 33 points a frame. The image landmarks are where each joint is in the
// picture, from 0 to 1. The world landmarks are the joints in meters around the middle of the hips,
// with x to the right, y down, and z away from the camera. The world landmarks give the pose but not
// where the person is, so the hip position comes from the picture: how big the body looks gives its
// distance from the camera, and where it is in the frame gives the rest.
//
// The two sets disagree. Measured on Grok Imagine clips, a hand that points 12 degrees up in the picture
// points 55 degrees up in the world landmarks, and a head seen upright leans 20 degrees too far forward.
// The picture is right about what it shows, so across and up come from the image landmarks, and only the
// depth comes from the world ones.
import { Vector3 } from "three";
import { fillGaps, fitCurve, oneEuro } from "./filters.js";

export const LANDMARK = {
  nose: 0,
  leftEar: 7,
  rightEar: 8,
  leftShoulder: 11,
  rightShoulder: 12,
  leftElbow: 13,
  rightElbow: 14,
  leftWrist: 15,
  rightWrist: 16,
  leftPinky: 17,
  rightPinky: 18,
  leftIndex: 19,
  rightIndex: 20,
  leftHip: 23,
  rightHip: 24,
  leftKnee: 25,
  rightKnee: 26,
  leftAnkle: 27,
  rightAnkle: 28,
  leftHeel: 29,
  rightHeel: 30,
  leftToe: 31,
  rightToe: 32,
};

const L = LANDMARK;
/** The joints that have to be in view for a frame to count as a full body. */
export const FULL_BODY = [L.leftShoulder, L.rightShoulder, L.leftHip, L.rightHip, L.leftKnee, L.rightKnee, L.leftAnkle, L.rightAnkle];
/** The joints that set the body's apparent size, and so its distance from the camera. */
const SCALE_JOINTS = [L.leftShoulder, L.rightShoulder, L.leftElbow, L.rightElbow, L.leftHip, L.rightHip, L.leftKnee, L.rightKnee, L.leftAnkle, L.rightAnkle];

/**
 * Settings for cleaning up the track. The filter settings were tuned on the feasibility clips
 * and on Grok Imagine clips.
 */
export const TRACK_DEFAULTS = {
  /** Vertical field of view assumed for the camera, in degrees. Only the hip's distance depends on it. */
  vfov: 40,
  /** Take across and up from the picture and only depth from the world landmarks. False uses the world ones alone. */
  fromPicture: true,
  /** Undo the extra turn the model gives the shoulders in a three-quarter view (see evenShoulders). */
  evenShoulders: true,
  /** A landmark the model is less sure of than this counts as missing. */
  minVisibility: 0.3,
  /** Gaps up to this long, in seconds, are filled in. Longer ones are left as they are. */
  maxGapSeconds: 0.25,
  /**
   * How much the joints are smoothed, as the spread of the weights in seconds (see fitCurve): across and up,
   * which come from the picture, and depth, which is a guess from one picture and shakes more. 0 turns it off.
   */
  jointSeconds: 0.09,
  depthSeconds: 0.15,
  /** The hip's distance from the camera comes from the body's size, which is noisy, so it's smoothed more. */
  depth: { minCutoff: 0.3, beta: 0.05, dCutoff: 1 },
  /** The hip's position in the frame. */
  screen: { minCutoff: 1.5, beta: 2, dCutoff: 1 },
};

/**
 * @typedef {import("../capture/capture.js").Capture} Capture
 * @typedef {{
 *   fps: number, n: number, aspect: number, vfov: number,
 *   joints: Vector3[][], root: Vector3[],
 *   found: boolean[], fullBody: boolean[], valid: boolean[], turned?: number,
 * }} Track
 *   joints: per frame, the 33 joints around the hips in meters, with y up and z toward the camera.
 *   root: per frame, the middle of the hips in camera space, with the camera at the origin looking down -z.
 *   found: the model found a person. fullBody: shoulders, hips, knees, and ankles were all in the frame
 *   (see wholeBodyInFrame).
 *   valid: the frame has a pose after short gaps are filled.
 *   turned: how many frames the pose model had back to front (see fixTurns).
 */

/**
 * @param {Capture} capture
 * @param {Partial<typeof TRACK_DEFAULTS>} [settings]
 * @returns {Track}
 */
export function prepareTrack(capture, settings = {}) {
  const options = { ...TRACK_DEFAULTS, ...settings };
  const { fps } = capture;
  const { frames, turned } = fixTurns(capture.frames);
  const n = frames.length;
  const aspect = capture.width / capture.height;
  const maxGap = Math.max(1, Math.round(options.maxGapSeconds * fps));
  const found = frames.map((frame) => Boolean(frame.world && frame.image));
  const fullBody = frames.map((frame) => Boolean(frame.image && wholeBodyInFrame(/** @type {number[][]} */ (frame.image))));

  // How far the hips are from the camera, and where they are in the frame.
  const f = 0.5 / Math.tan(((options.vfov / 2) * Math.PI) / 180);
  const depth = new Float64Array(n);
  const hipX = new Float64Array(n);
  const hipY = new Float64Array(n);
  const hasRoot = frames.map(() => false);
  frames.forEach((frame, i) => {
    if (!frame.image || !frame.world) return;
    const image = frame.image;
    const world = frame.world;
    const hx = (image[L.leftHip][0] + image[L.rightHip][0]) / 2;
    const hy = (image[L.leftHip][1] + image[L.rightHip][1]) / 2;
    const wx = (world[L.leftHip][0] + world[L.rightHip][0]) / 2;
    const wy = (world[L.leftHip][1] + world[L.rightHip][1]) / 2;
    // Least squares for s in: offset in the picture = s × offset in the world, using the joints the
    // model can see. Both offsets shrink the same way when a limb points at the camera, so s holds.
    let ab = 0;
    let bb = 0;
    for (const j of SCALE_JOINTS) {
      if (image[j][3] < 0.5 || world[j][3] < 0.5) continue;
      const ax = (image[j][0] - hx) * aspect;
      const ay = image[j][1] - hy;
      const bx = world[j][0] - wx;
      const by = world[j][1] - wy;
      ab += ax * bx + ay * by;
      bb += bx * bx + by * by;
    }
    if (bb < 0.05 || ab <= 0) return;
    depth[i] = f / (ab / bb);
    hipX[i] = hx;
    hipY[i] = hy;
    hasRoot[i] = true;
  });
  const valid = fillGaps(new Float64Array(n), found, maxGap).valid;
  const rootSeries = [depth, hipX, hipY].map((values) => {
    const filled = fillGaps(values, hasRoot, maxGap);
    // Frames with a pose but no size estimate (the model saw too few joints) are bridged with a straight
    // line, or hold the nearest value at the clip's ends.
    return fillGaps(filled.values, filled.valid, n, { straight: true }).values;
  });
  const d = oneEuro(rootSeries[0], fps, options.depth);
  const sx = oneEuro(rootSeries[1], fps, options.screen);
  const sy = oneEuro(rootSeries[2], fps, options.screen);

  /**
   * Joint j around the middle of the hips, in meters with y up and z toward the camera: the ray through
   * its place in the picture, followed out to its depth.
   * @param {Capture["frames"][number]} frame @param {number} j
   * @param {number} distance  How far the hips are from the camera.
   */
  const place = (frame, j, distance) => {
    const [wx, wy, wz] = /** @type {number[][]} */ (frame.world)[j];
    if (!options.fromPicture || !frame.image) return [wx, -wy, -wz];
    const [x, y] = /** @type {number[][]} */ (frame.image)[j];
    const [left, right] = [frame.image[L.leftHip], frame.image[L.rightHip]];
    const depth = distance + wz;
    const across = (x - 0.5) * depth - ((left[0] + right[0]) / 2 - 0.5) * distance;
    const down = (y - 0.5) * depth - ((left[1] + right[1]) / 2 - 0.5) * distance;
    return [(across * aspect) / f, -down / f, -wz];
  };
  // Each coordinate of each joint becomes a series over time. A landmark the model can't see
  // in a frame is a gap, filled from the frames around it when the gap is short.
  /** @type {Float64Array[][]} */
  const series = [];
  for (let j = 0; j < 33; j++) {
    const seen = frames.map((frame) => Boolean(frame.world && frame.world[j][3] >= options.minVisibility));
    // A frame with a person in it keeps its estimate for a landmark the model couldn't see, unless the
    // gap is short enough to fill. A guess from the rest of the body beats a hole.
    const axes = [0, 1, 2].map((axis) => {
      const raw = frames.map((frame, i) => (frame.world ? place(frame, j, d[i])[axis] : 0));
      const filled = fillGaps(raw, seen, maxGap);
      const usable = filled.valid.map((ok, i) => ok || found[i]);
      const short = fillGaps(filled.values, usable, maxGap);
      // Frames still empty (nobody in view for longer than maxGap) are bridged with a straight line, or
      // hold the nearest pose at the clip's ends. They're marked invalid anyway, but the filter runs
      // across them: zeros there would drag the frames beside them toward the origin, and a curve that
      // follows the slopes at both ends would swing past them over a long gap.
      return fillGaps(short.values, short.valid, n, { straight: true }).values;
    });
    series.push(axes);
  }

  const smooth = series.map((axes) =>
    axes.map((values, axis) => {
      const seconds = axis === 2 ? options.depthSeconds : options.jointSeconds;
      return seconds ? fitCurve(values, seconds * fps) : values;
    }),
  );
  /** @type {Vector3[][]} */
  const joints = [];
  /** @type {Vector3[]} */
  const root = [];
  for (let i = 0; i < n; i++) {
    const pose = [];
    for (let j = 0; j < 33; j++) pose.push(new Vector3(smooth[j][0][i], smooth[j][1][i], smooth[j][2][i]));
    // Recenter on the middle of the hips after filtering, so the hips stay the origin.
    const hip = pose[L.leftHip].clone().add(pose[L.rightHip]).multiplyScalar(0.5);
    for (const p of pose) p.sub(hip);
    joints.push(pose);
    root.push(new Vector3(((sx[i] - 0.5) * aspect * d[i]) / f, (-(sy[i] - 0.5) * d[i]) / f, -d[i]));
  }
  if (options.evenShoulders) evenShoulders(joints, found);
  return { fps, n, aspect, vfov: options.vfov, joints, root, found, fullBody, valid, turned };
}

/** Shoulder width as a share of the torso's length, for a clip that never shows it: 0.62 to 0.70 in front views. */
const SHOULDER_WIDTH = 0.67;
/** The most the depth between the shoulders is scaled down. It was 1.4 to 1.5 times too deep in the clip that showed it best. */
const MAX_SHOULDER_DEPTH = 1.6;
const LEFT_ARM = [11, 13, 15, 17, 19, 21];
const RIGHT_ARM = [12, 14, 16, 18, 20, 22];

/**
 * Undoes the extra turn the pose model gives the shoulders in a three-quarter view. It puts the near
 * shoulder too near and the far one too far, so the chest turns past where the person's is. The width gives
 * it away: one person's shoulders came out 31 cm wide facing the camera and 40 cm turned away from it, while
 * their hips stayed at 19 to 20. Across and up are right, because they come from the picture, so the depth
 * between the shoulders is what's divided down, by one factor for the whole clip: the one that keeps the
 * shoulders as wide in the turned frames as in the frames that face the camera. Each arm moves with its shoulder.
 * @param {Vector3[][]} joints  Changed in place.
 * @param {boolean[]} found
 * @returns {number} The factor, 1 when nothing was changed.
 */
export function evenShoulders(joints, found) {
  const median = (/** @type {number[]} */ values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const spans = joints.flatMap((pose, i) => {
    if (!found[i]) return [];
    const across = pose[L.leftShoulder].clone().sub(pose[L.rightShoulder]);
    const torso = pose[L.leftShoulder].clone().add(pose[L.rightShoulder]).sub(pose[L.leftHip]).sub(pose[L.rightHip]).length() / 2;
    const flat = Math.hypot(across.x, across.y);
    return [{ flat, deep: Math.abs(across.z), width: across.length(), torso, turn: Math.atan2(Math.abs(across.z), flat) }];
  });
  if (!spans.length) return 1;
  // Near the front view the width hardly depends on the depth, so those frames show the real one.
  const facing = spans.filter((s) => s.turn < Math.PI / 9);
  const width = facing.length >= spans.length / 10 ? median(facing.map((s) => s.width)) : SHOULDER_WIDTH * median(spans.map((s) => s.torso));
  // Side-on, the depth is nearly all of the width, and scaling it hardly changes which way the chest faces.
  const turned = spans.filter((s) => s.turn > Math.PI / 6 && s.turn < (Math.PI * 7) / 18 && s.flat < width);
  if (turned.length < spans.length / 20) return 1;
  const factor = Math.min(MAX_SHOULDER_DEPTH, Math.max(1, median(turned.map((s) => s.deep / Math.sqrt(width ** 2 - s.flat ** 2)))));
  for (const pose of joints) {
    const shift = ((pose[L.leftShoulder].z - pose[L.rightShoulder].z) * (1 - 1 / factor)) / 2;
    for (const j of LEFT_ARM) pose[j].z -= shift;
    for (const j of RIGHT_ARM) pose[j].z += shift;
  }
  return factor;
}

/**
 * What a frame read back to front adds to the cost of a path, and what changing reading between two frames
 * adds, in meters. The first keeps most frames as they were. The second is for people who really turn:
 * edge-on to the camera the two readings are the same, so there a path could change over for nothing.
 */
const TURNED_COST = 0.005;
const CHANGE_COST = 0.04;

/**
 * Undoes frames where the pose model has the body back to front. From the front and from behind a body has
 * the same outline, and when the face doesn't settle it (hair over it, a blur), the model can turn the
 * person round for a few frames: every left joint becomes a right one and depth is mirrored. In the video
 * nobody turns round in a 24th of a second, so of the two readings of each frame this picks the path
 * through the clip that moves the joints least.
 * @param {Capture["frames"]} frames
 * @returns {{ frames: Capture["frames"], turned: number }}  turned: how many frames were read the other way.
 */
export function fixTurns(frames) {
  const seen = frames.flatMap((frame, i) => (frame.world && frame.image ? [i] : []));
  const readings = seen.map((i) => [frames[i], turnRound(frames[i])]);
  // The cheapest path to each reading of each frame, and which reading of the frame before it came from.
  let cost = [0, TURNED_COST];
  /** @type {number[][]} */
  const from = [];
  for (let k = 1; k < seen.length; k++) {
    const steps = [0, 1].map((now) => {
      const paths = [0, 1].map((before) => cost[before] + distance(readings[k - 1][before], readings[k][now]) + (before === now ? 0 : CHANGE_COST));
      const best = paths[1] < paths[0] ? 1 : 0;
      return { best, cost: paths[best] + now * TURNED_COST };
    });
    from.push(steps.map((step) => step.best));
    cost = steps.map((step) => step.cost);
  }
  const out = frames.slice();
  let turned = 0;
  for (let k = seen.length - 1, reading = cost[1] < cost[0] ? 1 : 0; k >= 0; k--) {
    out[seen[k]] = readings[k][reading];
    turned += reading;
    if (k > 0) reading = from[k - 1][reading];
  }
  return { frames: out, turned };
}

/**
 * A frame's other reading: the same outline, seen from the other side.
 * @param {Capture["frames"][number]} frame
 */
function turnRound(frame) {
  // Each landmark's partner on the other side. The nose has none, the eyes are 1-3 and 4-6, and from the
  // ears on, each left landmark is followed by its right one.
  const partner = (/** @type {number} */ j) => (j === 0 ? 0 : j <= 3 ? j + 3 : j <= 6 ? j - 3 : j % 2 ? j + 1 : j - 1);
  const image = /** @type {NonNullable<typeof frame.image>} */ (frame.image);
  const world = /** @type {NonNullable<typeof frame.world>} */ (frame.world);
  return {
    ...frame,
    image: image.map((_, j) => image[partner(j)]),
    world: world.map((_, j) => /** @type {typeof world[number]} */ (world[partner(j)].map((v, axis) => (axis === 2 ? -v : v)))),
  };
}

/**
 * How far the limbs' joints are from one frame to another, on average, in meters.
 * @param {Capture["frames"][number]} a @param {Capture["frames"][number]} b
 */
function distance(a, b) {
  const joints = SCALE_JOINTS;
  return joints.reduce((sum, j) => {
    const p = /** @type {number[][]} */ (a.world)[j];
    const q = /** @type {number[][]} */ (b.world)[j];
    return sum + Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  }, 0) / joints.length;
}

/**
 * How sure the model has to be that it sees a joint. A knee in full view of the camera can score as low as
 * 0.3 when the trousers and the wall are both pale, or in the middle of a flip. An ankle that the picture's
 * edge cut off scored under 0.15, when it wasn't already placed outside the picture.
 */
const MIN_VISIBILITY = 0.25;

/**
 * Whether the shoulders, hips, knees, and ankles are all in the frame. Each joint has to be inside the
 * picture (and, when the model reports it, present in it), and of each left-right pair at least one has
 * to be visible. The other may be hidden behind the body: in a side view the far leg is behind
 * the near one, and the model still places it, with a low visibility score. A body cut off by the frame
 * fails, because then both joints of a pair are outside the picture or neither is visible. The nose has
 * to be inside the picture too, so a cropped head fails.
 * @param {number[][]} image  Image landmarks: x and y from 0 to 1, z, visibility, and presence if known.
 */
export function wholeBodyInFrame(image) {
  const inside = (/** @type {number[]} */ p) => p[0] >= -0.02 && p[0] <= 1.02 && p[1] >= -0.02 && p[1] <= 1.02 && (p[4] === undefined || p[4] >= 0.5);
  if (!inside(image[L.nose])) return false;
  for (let k = 0; k < FULL_BODY.length; k += 2) {
    const a = image[FULL_BODY[k]];
    const b = image[FULL_BODY[k + 1]];
    if (!inside(a) || !inside(b)) return false;
    if (a[3] < MIN_VISIBILITY && b[3] < MIN_VISIBILITY) return false;
  }
  return true;
}

/**
 * Where a joint is in camera space in frame i: the hip position plus the joint's offset from the hips.
 * @param {Track} track
 * @param {number} i
 * @param {number} j
 */
export function cameraSpace(track, i, j) {
  return track.joints[i][j].clone().add(track.root[i]);
}
