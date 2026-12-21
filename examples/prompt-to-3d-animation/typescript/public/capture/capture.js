// Reads every frame of a clip and finds the pose in it. The clip plays in a <video> element, each frame is
// copied to an ImageBitmap and handed to a pose worker, and the landmarks come back in order.
//
// On the CPU the heavy pose model takes a fraction of a second a frame, so the clip is split into a few
// stretches of consecutive frames, each read by its own <video> element and worker at the same time.
// Within a stretch the worker runs in video mode and tracks the person from frame to frame.

/** Hard limits, so a long upload can't tie up the browser for minutes. */
export const CAPTURE_LIMITS = { maxSeconds: 15, maxFrames: 450, maxFps: 30, maxSide: 960 };

/**
 * @typedef {[number, number, number, number]} Landmark  x, y, z, visibility
 * @typedef {{ t: number, image: Landmark[] | null, world: Landmark[] | null }} PoseFrame
 * @typedef {{ fps: number, width: number, height: number, duration: number, delegate: string,
 *   workers: number, msPerFrame: number, frames: PoseFrame[] }} Capture
 * @typedef {{ start?: number, end?: number, fps?: number, model?: string, worker?: string,
 *   delegate?: "CPU" | "GPU" | "auto", workers?: number,
 *   progress?: (done: number, total: number) => void, signal?: AbortSignal }} CaptureOptions
 */

/**
 * @param {string} src  A URL the page can load: a file the server saved, or a blob: URL for an upload.
 * @param {CaptureOptions} [options]
 * @returns {Promise<Capture>}
 */
export async function capturePose(src, options = {}) {
  const { signal } = options;
  const probe = await loadVideo(src, signal);
  const start = Math.max(0, options.start ?? 0);
  const end = Math.min(probe.duration, options.end ?? probe.duration, start + CAPTURE_LIMITS.maxSeconds);
  if (!(end > start)) throw new Error("The clip has no frames to read.");
  const fps = Math.min(CAPTURE_LIMITS.maxFps, options.fps ?? (await estimateFrameRate(probe, signal)));
  const total = Math.min(CAPTURE_LIMITS.maxFrames, Math.floor((end - start) * fps));
  if (total < 2) throw new Error("The clip is too short to capture.");
  const scale = Math.min(1, CAPTURE_LIMITS.maxSide / Math.max(probe.videoWidth, probe.videoHeight));
  const width = Math.round(probe.videoWidth * scale);
  const height = Math.round(probe.videoHeight * scale);
  release(probe);

  const model = options.model ?? "/models/pose_landmarker_heavy.task";
  const script = options.worker ?? "/capture/pose-worker.js";
  // A GPU is much faster when there is a real one. Without one (headless Chromium renders WebGL in
  // software) the CPU is, and then several workers share the frames.
  let delegate = options.delegate ?? "auto";
  if (delegate === "auto" && softwareRenderer()) delegate = "CPU";
  /** @type {Worker[]} */
  const workers = [];
  const stop = () => workers.forEach((worker) => worker.terminate());
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (delegate !== "CPU") {
      const worker = new Worker(script, { type: "module" });
      workers.push(worker);
      try {
        await call(worker, { type: "init", model, delegate: "GPU" }, "ready", signal);
        delegate = "GPU";
      } catch (error) {
        if (signal?.aborted || delegate === "GPU") throw error;
        worker.terminate();
        workers.pop();
        delegate = "CPU";
      }
    }
    if (delegate === "CPU") {
      const count = Math.max(1, Math.min(options.workers ?? Math.max(1, (navigator.hardwareConcurrency || 2) - 1), 4, Math.floor(total / 30) || 1));
      for (let i = 0; i < count; i++) workers.push(new Worker(script, { type: "module" }));
      await Promise.all(workers.map((worker) => call(worker, { type: "init", model, delegate: "CPU" }, "ready", signal)));
    }

    /** @type {PoseFrame[]} */
    const frames = new Array(total);
    let done = 0;
    let inferenceMs = 0;
    const size = Math.ceil(total / workers.length);
    await Promise.all(
      workers.map(async (worker, chunk) => {
        const first = chunk * size;
        const last = Math.min(total, first + size);
        const video = await loadVideo(src, signal);
        try {
          for (let index = first; index < last; index++) {
            signal?.throwIfAborted();
            // Half a frame in, so the seek lands inside the frame rather than on its edge.
            await seek(video, start + (index + 0.5) / fps, signal);
            const bitmap = await createImageBitmap(video, { resizeWidth: width, resizeHeight: height });
            // Video mode needs timestamps that increase within a worker, so they come from the frame's index.
            const result = await call(worker, { type: "frame", index, bitmap, timestamp: Math.round((index * 1000) / fps) }, "pose", signal, [bitmap]);
            frames[index] = { t: index / fps, image: result.image, world: result.world };
            inferenceMs += result.ms;
            options.progress?.(++done, total);
          }
        } finally {
          release(video);
        }
      }),
    );
    return { fps, width, height, duration: total / fps, delegate, workers: workers.length, msPerFrame: inferenceMs / total, frames };
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

/**
 * True when WebGL runs on the CPU (SwiftShader, llvmpipe), where the GPU delegate is many times slower
 * than the CPU one.
 */
export function softwareRenderer() {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return true;
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return /swiftshader|llvmpipe|softpipe|software/i.test(renderer);
}

/**
 * Sends one message to the worker and waits for its answer.
 * @param {Worker} worker
 * @param {any} message
 * @param {string} expected
 * @param {AbortSignal | undefined} signal
 * @param {Transferable[]} [transfer]
 * @returns {Promise<any>}
 */
function call(worker, message, expected, signal, transfer = []) {
  return new Promise((resolve, reject) => {
    const done = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    /** @param {MessageEvent} event */
    const onMessage = ({ data }) => {
      if (data.type === "error") {
        done();
        reject(new Error(`Pose estimation failed: ${data.message}`));
      } else if (data.type === expected) {
        done();
        resolve(data);
      }
    };
    /** @param {ErrorEvent} event */
    const onError = (event) => {
      done();
      reject(new Error(`The pose worker stopped: ${event.message || "it couldn't load"}`));
    };
    const onAbort = () => {
      done();
      reject(signal?.reason ?? new DOMException("Stopped", "AbortError"));
    };
    if (signal?.aborted) return onAbort();
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.postMessage(message, transfer);
  });
}

/**
 * @param {string} src
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<HTMLVideoElement>}
 */
async function loadVideo(src, signal) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  await new Promise((resolve, reject) => {
    video.addEventListener("loadeddata", resolve, { once: true });
    video.addEventListener("error", () => reject(new Error("The browser couldn't decode the clip. Use an MP4 (H.264) or WebM file.")), { once: true });
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    video.src = src;
  });
  if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("The clip has no length.");
  return video;
}

/** @param {HTMLVideoElement} video */
function release(video) {
  video.pause();
  video.removeAttribute("src");
  video.load();
}

/**
 * Plays a moment of the clip and measures the time between frames, because a <video> element doesn't
 * report its frame rate. Sampling at the clip's own rate means no frame is read twice or skipped.
 * @param {HTMLVideoElement} video
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<number>}
 */
async function estimateFrameRate(video, signal) {
  if (!("requestVideoFrameCallback" in video)) return 24;
  /** @type {number[]} */
  const times = [];
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    /** @type {VideoFrameRequestCallback} */
    const onFrame = (_now, meta) => {
      times.push(meta.mediaTime);
      if (times.length >= 12 || signal?.aborted) {
        clearTimeout(timer);
        resolve(undefined);
      } else video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
    video.play().catch(() => resolve(undefined));
  });
  video.pause();
  const gaps = times
    .slice(1)
    .map((time, index) => time - times[index])
    .filter((gap) => gap > 0.004);
  if (gaps.length < 3) return 24;
  // A busy machine drops frames while playing, which makes some gaps two or three frames long, so the
  // typical gap misleads. One short gap can be timestamp jitter, so it isn't trusted alone either: the
  // frame time is the median of the gaps within 1.5 times the shortest.
  const shortest = Math.min(...gaps);
  const near = gaps.filter((gap) => gap <= shortest * 1.5).sort((a, b) => a - b);
  const fps = 1 / near[Math.floor(near.length / 2)];
  // Snap to the rates cameras and video models actually use.
  const common = [12, 15, 24, 25, 30, 50, 60];
  return common.reduce((best, rate) => (Math.abs(rate - fps) < Math.abs(best - fps) ? rate : best), 24);
}

/**
 * @param {HTMLVideoElement} video
 * @param {number} time
 * @param {AbortSignal | undefined} signal
 */
async function seek(video, time, signal) {
  // On a busy machine a seek can stall; a second try usually lands. Some files can't be read out of order
  // at all: WebM recorded in a browser often has no seek index.
  for (let attempt = 0; ; attempt++) {
    try {
      return await seekOnce(video, attempt ? time + 0.001 : time, signal);
    } catch (error) {
      if (attempt || signal?.aborted) throw error;
    }
  }
}

/**
 * @param {HTMLVideoElement} video
 * @param {number} time
 * @param {AbortSignal | undefined} signal
 */
function seekOnce(video, time, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The browser couldn't jump to ${time.toFixed(2)} s in this video. Save it as an MP4 and try again.`)), 30_000);
    video.addEventListener(
      "seeked",
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
      { once: true },
    );
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
    video.currentTime = time;
  });
}
