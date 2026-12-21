// Runs MediaPipe Pose Landmarker off the main thread, so the page stays responsive while every frame of
// the clip is read. The page sends one ImageBitmap per frame and gets back the 33 image landmarks and the
// 33 world landmarks for the person in it, or null when nobody was found.
import { FilesetResolver, PoseLandmarker } from "/vendor/mediapipe/vision_bundle.mjs";

/** @type {PoseLandmarker | undefined} */
let landmarker;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "init") {
      // The module build of the Wasm runtime, because this is a module worker and can't use importScripts().
      const fileset = await FilesetResolver.forVisionTasks("/vendor/mediapipe/wasm", true);
      landmarker = await PoseLandmarker.createFromOptions(fileset, {
        // The heavy model is the most accurate of the three. The CPU delegate runs everywhere, including
        // headless Chromium, and is fast enough for a clip of a few hundred frames.
        baseOptions: { modelAssetPath: data.model, delegate: data.delegate ?? "CPU" },
        // Video mode tracks the person from frame to frame instead of searching every frame from scratch.
        runningMode: "VIDEO",
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      self.postMessage({ type: "ready" });
      return;
    }
    if (data.type === "frame") {
      if (!landmarker) throw new Error("The pose model isn't loaded yet");
      // Timestamps have to increase from frame to frame, so they come from the frame's index.
      const started = performance.now();
      const result = landmarker.detectForVideo(data.bitmap, data.timestamp);
      const ms = performance.now() - started;
      data.bitmap.close();
      const landmarks = result.landmarks[0];
      const world = result.worldLandmarks[0];
      self.postMessage({
        type: "pose",
        index: data.index,
        ms,
        // Presence (is the joint inside the picture) is kept when the model reports it.
        image: landmarks ? landmarks.map((p) => (p.presence === undefined ? [p.x, p.y, p.z, p.visibility ?? 0] : [p.x, p.y, p.z, p.visibility ?? 0, p.presence])) : null,
        world: world ? world.map((p) => [p.x, p.y, p.z, p.visibility ?? 0]) : null,
      });
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
