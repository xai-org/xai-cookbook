// Everything that happens to a clip in the browser, in order: find the pose in every frame, put the motion
// on the mannequin (and on the user's own character, if there is one), render the frames Grok compares,
// and write the GLB and BVH. The page calls it step by step to show each one; terminal mode calls it in
// headless Chromium.
import { capturePose } from "../capture/capture.js";
import { toBVH, toClip, toGLB } from "./export.js";
import { createMannequin } from "./mannequin.js";
import { contactSheet, renderPairs, sampleFrames } from "./render.js";
import { resetPose } from "./rig.js";
import { solveOutputs } from "./solve.js";

/** How many moments go on the contact sheet Grok judges. */
export const SHEET_MOMENTS = 6;

/**
 * @typedef {{ model: import("three").Object3D, vrmHumanBones?: Record<string, import("three").Object3D>, rig?: import("./rig.js").Rig }} Character
 *   rig: the skeleton as measured when the file was loaded, in its rest pose.
 * @typedef {{
 *   videoUrl: string, name: string, loop: boolean, rootMotion?: "root" | "in-place",
 *   character?: Character, signal?: AbortSignal,
 *   step?: (step: "capture" | "solve" | "render" | "export", detail?: any) => void,
 *   progress?: (done: number, total: number) => void,
 *   delegate?: "CPU" | "GPU" | "auto",
 * }} ProcessOptions
 */

/**
 * @param {ProcessOptions} options
 */
export async function processClip(options) {
  const { videoUrl, name, loop, signal } = options;
  const rootMotion = options.rootMotion ?? "root";
  options.step?.("capture");
  const started = performance.now();
  const capture = await capturePose(videoUrl, { signal, progress: options.progress, delegate: options.delegate });
  const captureSeconds = (performance.now() - started) / 1000;

  options.step?.("solve");
  // The mannequin always gets the motion: Grok judges it, and the BVH is written from its skeleton.
  // Root motion keeps the judged mannequin where the person was, so it lines up with the video; the GLB
  // and the BVH both follow the Travel setting (solveOutputs).
  const mannequin = createMannequin();
  const target = options.character;
  const { judged, exported, bvh: bvhMotion } = solveOutputs(capture, mannequin, { loop, rootMotion, character: target });
  const exportModel = target?.model ?? mannequin;
  options.step?.("solve", judged.report);

  options.step?.("render");
  const frames = sampleFrames(judged.motion.n, SHEET_MOMENTS);
  const pairs = await renderPairs({ solved: judged, model: mannequin, videoUrl, frames, signal });
  const sheet = contactSheet(pairs);
  const sheetBlob = await new Promise((resolve) => sheet.toBlob(resolve, "image/png"));
  options.step?.("render", { frames });

  options.step?.("export");
  signal?.throwIfAborted();
  resetPose(exported.rig);
  const clip = toClip(exported.motion, exported.rig, exported.root, name);
  const glb = await toGLB(exportModel, clip);
  const bvh = toBVH(bvhMotion.motion, bvhMotion.rig, bvhMotion.root, { looped: Boolean(bvhMotion.report.loop) });
  options.step?.("export", { glbBytes: glb.byteLength });

  return {
    capture: { fps: capture.fps, width: capture.width, height: capture.height, frames: capture.frames.length, delegate: capture.delegate, workers: capture.workers, msPerFrame: capture.msPerFrame, seconds: captureSeconds },
    report: judged.report,
    exportReport: exported.report,
    sheet: /** @type {Blob} */ (sheetBlob),
    sheetMoments: pairs.map((pair) => pair.time),
    glb,
    bvh,
    clip,
    exported,
    exportModel,
    judged,
    mannequin,
  };
}

/**
 * Loads a GLB or VRM the user picked, and the human bones a VRM file names.
 * @param {ArrayBuffer} data
 * @returns {Promise<Character>}
 */
export async function loadCharacter(data) {
  if (data.byteLength > 60 * 1024 * 1024) throw new Error("Pick a character file of 60 MB or less.");
  const view = new DataView(data);
  // A binary glTF starts with "glTF". VRM files are binary glTF too.
  if (data.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) throw new Error("That isn't a GLB or VRM file.");
  const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
  const { vrmHumanBoneNodes } = await import("./rig.js");
  const gltf = await new GLTFLoader().parseAsync(data, "");
  /** @type {Record<string, import("three").Object3D>} */
  const vrmHumanBones = {};
  for (const [bone, index] of Object.entries(vrmHumanBoneNodes(gltf.parser.json))) {
    vrmHumanBones[bone] = await gltf.parser.getDependency("node", index);
  }
  return { model: gltf.scene, vrmHumanBones };
}
