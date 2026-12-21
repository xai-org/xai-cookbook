// The page: runs each step as a cell in the notebook on the left, and shows the result on the right.
// The server plans and films (it holds the API key) and streams those steps as server-sent events. The
// capture, the retargeting, and the export run here, in the browser, through public/motion/process.js.
import { Vector3 } from "three";
import { loadCharacter, processClip } from "./motion/process.js";
import { videoCamera } from "./motion/render.js";
import { describeRig } from "./motion/rig.js";
import { Viewer } from "./viewer.js";

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const log = $("log");
const go = /** @type {HTMLButtonElement} */ ($("go"));
const player = /** @type {HTMLVideoElement} */ ($("player"));
const scrub = /** @type {HTMLInputElement} */ ($("scrub"));
const playButton = /** @type {HTMLButtonElement} */ ($("play"));
const viewer = new Viewer($("three"));

/** @type {AbortController | null} */
let running = null;
/** @type {{ model: import("three").Object3D, vrmHumanBones?: Record<string, import("three").Object3D>, rig: import("./motion/rig.js").Rig, name: string } | null} */
let character = null;
/** @type {File | null} */
let ownVideo = null;
let cells = 0;
/** @type {string[]} */
let blobs = [];
// The stretch of the video the animation was made from, in seconds. A loop is cut from the middle, and the
// player shows only that part, so the person and the character do the same thing all the way round.
const WHOLE = { from: 0, to: Infinity };
let span = WHOLE;

const LIMITS = { move: 120, style: 120, upload: 100 * 1024 * 1024 };

// The server writes a token into the page, and its API steps require it, so other sites can't call them.
const TOKEN = document.querySelector('meta[name="api-token"]')?.getAttribute("content") ?? "";
/** @param {string} path @param {Record<string, string>} [params] */
function api(path, params = {}) {
  return `${path}?${new URLSearchParams({ ...params, token: TOKEN })}`;
}

// The sample moves, kept so they can be offered again under each finished run.
const samples = /** @type {HTMLElement} */ ($("chips").cloneNode(true));
samples.removeAttribute("id");
/** @param {HTMLElement} chips */
function wireChips(chips) {
  for (const chip of chips.querySelectorAll("button")) {
    chip.addEventListener("click", () => {
      if (running) return;
      /** @type {HTMLInputElement} */ ($("move")).value = chip.textContent ?? "";
      /** @type {HTMLFormElement} */ ($("form")).requestSubmit();
    });
  }
}
wireChips($("chips"));
function offerSamples() {
  const more = document.createElement("div");
  more.className = "more";
  more.innerHTML = `<p class="label">Try another</p>`;
  const chips = /** @type {HTMLElement} */ (samples.cloneNode(true));
  wireChips(chips);
  more.append(chips);
  log.append(more);
}

// While a run is going the button is Stop, and Stop works even if the move field is now empty: form
// validation would otherwise block the submit. A click (or Enter, which clicks the button) stops here.
$("go").addEventListener("click", (event) => {
  if (!running) return;
  event.preventDefault();
  stop();
});

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (running) stop();
  else void start();
});

$("character").addEventListener("change", async (event) => {
  const input = /** @type {HTMLInputElement} */ (event.target);
  const file = input.files?.[0];
  const label = $("character-label");
  if (!file) return;
  try {
    const loaded = await loadCharacter(await file.arrayBuffer());
    // Check the skeleton now, so a model that won't work says so before a run is paid for.
    const rig = describeRig(loaded.model, { vrmHumanBones: loaded.vrmHumanBones });
    character = { ...loaded, rig, name: file.name };
    label.textContent = `Character: ${file.name}`;
  } catch (error) {
    character = null;
    input.value = "";
    label.textContent = `Couldn't use ${file.name}: ${messageOf(error)}`;
  }
});

// What the retry would add: one more clip of the same length on the same video model, billed per second
// (the rates the API billed on 2026-12-19). The plan picks the length when it's left to Grok: 5 to 8 s.
const PRICE_PER_SECOND = { "grok-imagine-video-1.5": 0.14, "grok-imagine-video-1.5-lite": 0.03 };
function showRetryCost() {
  const rate = PRICE_PER_SECOND[/** @type {keyof typeof PRICE_PER_SECOND} */ (value("model"))] ?? 0.14;
  const seconds = Number(value("seconds"));
  const extra = seconds ? `about $${(rate * seconds).toFixed(2)} more` : `$${(rate * 5).toFixed(2)} to $${(rate * 8).toFixed(2)} more`;
  $("retry-cost").textContent = `(films a second video: ${extra})`;
}
for (const id of ["model", "seconds"]) $(id).addEventListener("change", showRetryCost);
showRetryCost();

// The log follows the step that's running, unless the reader has scrolled up to look at an earlier one.
let stick = true;
log.addEventListener("scroll", () => {
  stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 48;
});
new MutationObserver(() => {
  if (stick) log.scrollTop = log.scrollHeight;
}).observe(log, { childList: true, subtree: true, characterData: true });
// A picture (the frames Grok compares) grows its cell when it loads, after the mutation above.
log.addEventListener("load", () => {
  if (stick) log.scrollTop = log.scrollHeight;
}, true);

$("video").addEventListener("change", (event) => {
  const input = /** @type {HTMLInputElement} */ (event.target);
  const file = input.files?.[0] ?? null;
  if (file && file.size > LIMITS.upload) {
    input.value = "";
    ownVideo = null;
    alertCell("The video is larger than 100 MB.");
    return;
  }
  ownVideo = file;
  label(ownVideo ? "Capture video" : "Animate");
});

playButton.addEventListener("click", () => {
  if (player.paused) void player.play();
  else player.pause();
});
player.addEventListener("play", () => {
  playButton.textContent = "Pause";
  playButton.setAttribute("aria-label", "Pause");
  requestAnimationFrame(follow);
});
player.addEventListener("pause", () => {
  playButton.textContent = "Play";
  playButton.setAttribute("aria-label", "Play");
});
player.addEventListener("seeked", sync);
scrub.addEventListener("input", () => {
  const { from, length } = shown();
  player.currentTime = from + Number(scrub.value) * length;
  sync();
});

// While the video plays, the 3D view follows its clock.
function follow() {
  sync();
  if (!player.paused) requestAnimationFrame(follow);
}
function sync() {
  const { from, length } = shown();
  // Back to the start of a loop when it plays past the end, or when the video has just loaded. The slack is
  // for a seek that lands just before the time asked for.
  const past = !player.paused && player.currentTime >= from + length;
  if (span !== WHOLE && length && !player.seeking && (past || player.currentTime < from - 0.02)) player.currentTime = from;
  const time = Math.min(Math.max(0, player.currentTime - from), length);
  viewer.setTime(time);
  if (length) scrub.value = String(time / length);
  $("time").textContent = `${time.toFixed(2)} / ${length.toFixed(2)} s`;
}
/** The part of the video the player shows: where it starts, and how long it is. */
function shown() {
  const duration = player.duration || 0;
  const from = Math.min(span.from, duration);
  return { from, length: Math.min(span.to, duration) - from };
}

async function start() {
  const move = /** @type {HTMLInputElement} */ ($("move")).value.trim();
  const style = /** @type {HTMLInputElement} */ ($("style")).value.trim();
  if (!move || move.length > LIMITS.move || style.length > LIMITS.style) return alertCell(`Describe the move in 1 to ${LIMITS.move} characters.`);
  reset();
  running = new AbortController();
  const { signal } = running;
  go.classList.add("stop");
  label("Stop");
  try {
    let take;
    if (ownVideo) {
      take = await upload(move, ownVideo, signal);
    } else {
      const params = new URLSearchParams({ move, style, seconds: value("seconds"), mode: value("mode"), model: value("model") });
      take = await stream(api("/api/run", Object.fromEntries(params)), signal);
    }
    preview(take);
    const autoRetry = /** @type {HTMLInputElement} */ ($("auto-retry")).checked;
    let first;
    try {
      first = await processTake(take, signal);
    } catch (error) {
      // A filmed take the capture refuses because it lost the body is usually the video's fault, so it
      // gets the run's one retry, before any check is paid for. If the retake fails too, the run fails.
      const framing = messageOf(error);
      if (signal.aborted || ownVideo || !autoRetry || !/^(?:Pose tracking lost the full body|No full body found) in \d+% of frames/.test(framing)) throw error;
      const note = document.createElement("p");
      note.className = "note";
      note.textContent = "Pose tracking lost the body in too many frames, so Grok Imagine films one more take.";
      log.append(note);
      const retake = await stream(api("/api/retry", { run: take.run, framing }), signal);
      preview(retake);
      first = await processTake(retake, signal);
    }
    const takes = [first];
    // One retry at most, and only when the check says a new video would help. If the retry fails, the
    // take already captured is still delivered.
    const last = takes[0];
    if (!last.passed && last.canRetry && autoRetry) {
      try {
        const next = await stream(api("/api/retry", { run: take.run }), signal);
        preview(next);
        takes.push(await processTake(next, signal));
      } catch (error) {
        if (signal.aborted) throw error;
        if (!(error instanceof Shown)) alertCell(messageOf(error));
        const note = document.createElement("p");
        note.className = "note";
        note.textContent = "The retry failed, so the first take is kept.";
        log.append(note);
      }
    }
    // Keep the take Grok scored highest. A take whose check failed counts lowest.
    const score = (/** @type {{ verdict: any }} */ t) => t.verdict?.score ?? -1;
    const best = takes.reduce((a, b) => (score(b) > score(a) ? b : a));
    await finish(best, takes, signal);
  } catch (error) {
    if (!signal.aborted && !(error instanceof Shown)) alertCell(messageOf(error));
  } finally {
    if (running?.signal === signal) {
      running = null;
      offerSamples();
    }
    go.classList.remove("stop");
    label(ownVideo ? "Capture video" : "Animate");
  }
}

/**
 * Plays the filmed (or uploaded) clip in the video panel while the capture reads it, so the panel isn't
 * blank for the minutes the capture takes. The 3D view joins it when the motion is ready.
 * @param {{ url: string, name: string }} take
 */
function preview(take) {
  $("title").textContent = take.name;
  player.src = take.url;
  player.loop = true;
  $("video-empty").hidden = true;
  // Play and the slider work on the clip alone until the 3D view joins it.
  playButton.disabled = false;
  scrub.disabled = false;
  void player.play().catch(() => {});
}

function stop() {
  running?.abort(new DOMException("Stopped", "AbortError"));
  running = null;
  for (const cell of log.querySelectorAll(".cell.running")) finishCell(/** @type {HTMLElement} */ (cell), "Stopped", "failed");
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = "Stopped. A video that had started still renders and is billed, because the API can't cancel one.";
  log.append(note);
}

/**
 * Opens a server-sent event stream for the plan and film steps, adding a cell for each, and resolves
 * when the video is ready.
 * @param {string} url @param {AbortSignal} signal
 * @returns {Promise<{ run: string, take: number, url: string, name: string, loop: boolean }>}
 */
function stream(url, signal) {
  return new Promise((resolve, reject) => {
    const source = new EventSource(url);
    /** @type {HTMLElement | null} */
    let cell = null;
    /** @type {HTMLElement | null} */
    let thought = null;
    /** @type {HTMLElement | null} */
    let rendering = null;
    const close = () => source.close();
    signal.addEventListener("abort", () => {
      close();
      reject(signal.reason);
    }, { once: true });
    const on = (/** @type {string} */ name, /** @type {(data: any) => void} */ handle) =>
      source.addEventListener(name, (event) => handle(JSON.parse(/** @type {MessageEvent} */ (event).data)));
    on("step", ({ step, take }) => {
      if (cell) finishCell(cell, "Done");
      cell = addCell(step === "plan" ? "Plan the shot" : take > 1 ? `Film take ${take}` : "Film the move", step === "plan" ? "Thinking" : "Starting");
      thought = null;
    });
    on("reasoning", ({ text }) => {
      if (!cell) return;
      thought ??= append(cell, "p", "thought");
      thought.textContent += text;
      thought.scrollTop = thought.scrollHeight;
    });
    on("plan", ({ plan }) => {
      const target = cell ?? addCell("Plan for the next take", "");
      append(target, "p", "", `<b>${escape(plan.name)}</b>: ${plan.seconds} s, ${escape(plan.view)} view${plan.loop ? ", loops" : ""}`);
      append(target, "pre", "prompt").textContent = plan.prompt;
      const poses = append(target, "ol", "poses");
      for (const pose of plan.key_poses) append(poses, "li", "", `${pose.at.toFixed(1)} s: ${escape(pose.pose)}`);
      if (!cell) finishCell(target, "Revised");
    });
    on("started", ({ seconds }) => {
      if (!cell) return;
      status(cell, "Rendering");
      rendering = append(cell, "p", "note", `Rendering ${seconds} seconds of video.`);
      rendering.dataset.seconds = String(seconds);
      append(cell, "div", "bar", "<i></i>");
    });
    on("progress", ({ percent }) => {
      if (!cell) return;
      status(cell, `${percent}%`);
      const bar = /** @type {HTMLElement | null} */ (cell.querySelector(".bar > i"));
      if (bar) bar.style.width = `${percent}%`;
    });
    on("reference", ({ url: image }) => {
      if (cell) append(cell, "img", "sheet").setAttribute("src", image);
    });
    on("cost", ({ totalUsd }) => setCost(totalUsd));
    on("video", (data) => {
      // The video is ready, whatever the last progress report said.
      const bar = /** @type {HTMLElement | null} */ (cell?.querySelector(".bar > i") ?? null);
      if (bar) bar.style.width = "100%";
      if (rendering) rendering.textContent = `Filmed ${rendering.dataset.seconds} seconds of video.`;
      if (cell) finishCell(cell, "Done");
      close();
      resolve(data);
    });
    on("failure", ({ message }) => {
      if (cell) failCell(cell, message);
      close();
      reject(new Shown(message));
    });
    source.onerror = () => {
      close();
      reject(new Error("The connection to the server dropped."));
    };
  });
}

/**
 * Uploads the user's own video, which starts a run at the capture.
 * @param {string} move @param {File} file @param {AbortSignal} signal
 */
async function upload(move, file, signal) {
  const cell = addCell("Upload your video", "Uploading");
  const loop = value("loop") === "true";
  const response = await fetch(api("/api/upload", { move, loop: String(loop) }), { method: "POST", body: file, signal });
  if (!response.ok) {
    const message = await response.text();
    failCell(cell, message);
    throw new Shown(message);
  }
  finishCell(cell, "Done");
  return response.json();
}

/**
 * Captures one take, puts it on the character, and has Grok check it.
 * @param {{ run: string, take: number, url: string, name: string, loop: boolean }} take @param {AbortSignal} signal
 */
async function processTake(take, signal) {
  const loopSetting = value("loop");
  const loop = loopSetting ? loopSetting === "true" : take.loop;
  const capture = addCell(take.take > 1 ? `Capture take ${take.take}` : "Find the pose in every frame", "Loading the pose model");
  const bar = append(capture, "div", "bar", "<i></i>");
  /** @type {HTMLElement | null} */
  let motionCell = null;
  /** @type {HTMLElement | null} */
  let current = capture;
  let out;
  try {
    out = await processClip({
      videoUrl: take.url,
      name: take.name,
      loop,
      rootMotion: /** @type {"root" | "in-place"} */ (value("travel")),
      character: character ?? undefined,
      signal,
      progress: (done, total) => {
        status(capture, `Frame ${done} of ${total}`);
        /** @type {HTMLElement} */ (bar.firstElementChild).style.width = `${(100 * done) / total}%`;
      },
      step: (step, detail) => {
        if (step === "solve" && !detail) {
          finishCell(capture, "Done");
          current = motionCell = addCell("Put the motion on the character", "Solving");
        } else if (step === "solve" && detail && motionCell) {
          const r = detail;
          append(motionCell, "div", "stats", [
            stat("Full body tracked", `${Math.round(r.fullBody * 100)}%`),
            stat("Noise", `${r.noiseDegPerSecond.toFixed(0)}°/s`),
            stat("Foot slide", `${r.footSlideBeforeCm.toFixed(2)} → ${r.footSlideAfterCm.toFixed(2)} cm`),
            stat("Planted frames", String(r.plantedFrames)),
            r.loop ? stat("Loop", `frames ${r.loop.from}–${r.loop.to}`) : "",
          ].join(""));
          finishCell(motionCell, `${r.seconds.toFixed(1)} s of animation`);
        } else if (step === "render" && !detail) {
          current = addCell(take.take > 1 ? `Check take ${take.take}` : "Check it against the video", "Rendering frames");
        }
      },
    });
  } catch (error) {
    if (!signal.aborted && current) failCell(current, messageOf(error));
    throw error instanceof Error && !signal.aborted ? new Shown(messageOf(error)) : error;
  }
  const cell = /** @type {HTMLElement} */ (current);
  const sheetUrl = keep(URL.createObjectURL(out.sheet));
  const image = append(cell, "img", "sheet");
  image.setAttribute("src", sheetUrl);
  image.setAttribute("alt", "Moments of the video, each next to the same moment of the mannequin");
  status(cell, "Grok is comparing");
  const params = { run: take.run, take: String(take.take), fullBody: String(out.report.fullBody), noise: String(out.report.noiseDegPerSecond), slide: String(out.report.footSlideAfterCm) };
  const response = await fetch(api("/api/check", params), { method: "POST", body: out.sheet, headers: { "content-type": "image/png" }, signal });
  if (!response.ok) {
    // The animation is made; a check that fails doesn't take it away. It's delivered unchecked.
    const message = await response.text();
    const spent = response.headers.get("x-total-usd");
    if (spent !== null && Number.isFinite(Number(spent))) setCost(Number(spent));
    failCell(cell, `The check failed: ${message}`);
    return { take, out, verdict: null, passed: false, canRetry: false, checkError: message };
  }
  const { verdict, passed, totalUsd, canRetry, looks } = await response.json();
  setCost(totalUsd);
  showVerdict(cell, verdict, passed);
  if (looks.length > 1) append(cell, "p", "note", `Grok looked ${looks.length} times and scored it ${looks.slice(0, -1).join(", ")} and ${looks.at(-1)}. The middle look counts.`);
  finishCell(cell, `${verdict.score}/100`, passed ? "done" : "failed");
  return { take, out, verdict, passed, canRetry, checkError: null };
}

/**
 * Shows the kept take in the player, offers the downloads, and saves the files next to the video.
 * @param {Awaited<ReturnType<typeof processTake>>} best @param {Awaited<ReturnType<typeof processTake>>[]} takes @param {AbortSignal} signal
 */
async function finish(best, takes, signal) {
  const { out, take } = best;
  $("title").textContent = take.name;
  player.src = take.url;
  player.loop = true;
  $("video-empty").hidden = true;
  span = out.report.loop ? { from: out.report.loop.from / out.report.fps, to: out.report.loop.to / out.report.fps } : WHOLE;
  // Start the 3D view from where the video's camera was, scaled to the character.
  const camera = videoCamera(out.judged.stage, out.judged.track.vfov, out.judged.track.aspect);
  const scale = out.exported.motion.scale;
  const hips = out.exported.rig.restWorldPosition.get(out.exported.rig.bones.hips);
  viewer.show(out.exportModel, out.clip, { position: camera.position.clone().multiplyScalar(scale), target: new Vector3(0, hips ? hips.y * 0.85 : 0.9, 0) });
  playButton.disabled = false;
  scrub.disabled = false;
  // Changing the source stops the video without a pause event, so the button would still say Pause.
  void player.play().catch(() => playButton.replaceChildren("Play"));
  $("verdict").hidden = false;
  if (best.verdict) showVerdict($("verdict"), best.verdict, best.passed, true);
  else $("verdict").textContent = `Not checked: ${best.checkError}`;

  const cell = addCell("Export", "Saving");
  const glbUrl = keep(URL.createObjectURL(new Blob([out.glb], { type: "model/gltf-binary" })));
  const bvhUrl = keep(URL.createObjectURL(new Blob([out.bvh], { type: "text/plain" })));
  const slug = take.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "move";
  link("dl-glb", glbUrl, `${slug}.glb`);
  link("dl-bvh", bvhUrl, `${slug}.bvh`);
  link("dl-video", take.url, `${slug}${take.url.endsWith(".webm") ? ".webm" : ".mp4"}`);
  $("downloads").hidden = false;
  const report = {
    capture: out.capture,
    motion: out.report,
    exportedMotion: out.exportReport,
    character: character?.name ?? "mannequin",
    rootMotion: value("travel"),
    keptTake: take.take,
    takes: takes.map((t) => ({ take: t.take.take, score: t.verdict?.score ?? null, passed: t.passed, checkError: t.checkError })),
  };
  const save = async (/** @type {string} */ kind, /** @type {BodyInit} */ body) => {
    const response = await fetch(api("/api/save", { run: take.run, kind }), { method: "POST", body, signal });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  };
  try {
    await save("glb", new Blob([out.glb]));
    await save("bvh", out.bvh);
    const saved = await save("report", JSON.stringify(report));
    link("dl-report", saved.url, "report.json");
    const folder = String(saved.path).replace(/\/report\.json$/, "");
    $("saved").hidden = false;
    $("saved").textContent = `Saved the GLB, BVH, video, and report to ${folder}`;
    finishCell(cell, "Saved");
    append(cell, "p", "note", `The animation is named "${escape(out.clip.name)}" and is ${out.clip.duration.toFixed(2)} s long, on ${escape(character?.name ?? "the mannequin")}.`);
  } catch (error) {
    if (!signal.aborted) failCell(cell, `Couldn't save: ${messageOf(error)}`);
  }
  sync();
}

/** @param {HTMLElement} target @param {any} verdict @param {boolean} passed @param {boolean} [summaryOnly] */
function showVerdict(target, verdict, passed, summaryOnly = false) {
  const parts = verdict.parts.map((/** @type {any} */ p) => `<span>${p.part.replace("_", " ")}</span><span class="meter"><i style="width:${p.score * 10}%"></i></span><small>${p.score}/10</small>`).join("");
  const problems = verdict.problems.map((/** @type {any} */ p) => `<li><b>${p.kind.replace("_", " ")}</b> (${p.part.replace("_", " ")}${p.moments.length ? `, #${p.moments.join(", #")}` : ""}): ${escape(p.detail)}</li>`).join("");
  const html = `<div><span class="score ${passed ? "pass" : "fail"}">${verdict.score}</span><span class="label"> / 100, ${passed ? "passes" : "doesn't pass"} the check</span></div>
    <p style="margin:0">${escape(verdict.summary)}</p>
    ${summaryOnly ? "" : `<div class="parts">${parts}</div>`}
    ${problems ? `<ul class="problems">${problems}</ul>` : ""}`;
  if (target.classList.contains("cell")) append(target, "div", "", html);
  else target.innerHTML = html;
}

function reset() {
  for (const url of blobs) URL.revokeObjectURL(url);
  blobs = [];
  cells = 0;
  stick = true;
  log.replaceChildren();
  viewer.clear();
  player.removeAttribute("src");
  player.load();
  span = WHOLE;
  $("video-empty").hidden = false;
  $("verdict").hidden = true;
  $("downloads").hidden = true;
  $("saved").hidden = true;
  playButton.disabled = true;
  scrub.disabled = true;
  setCost(0);
}

/** @param {string} title @param {string} state */
function addCell(title, state) {
  const cell = document.createElement("section");
  cell.className = "cell running";
  cell.innerHTML = `<header><span class="n">${++cells}</span><h3></h3><span class="status"></span></header><div class="body"></div>`;
  /** @type {HTMLElement} */ (cell.querySelector("h3")).textContent = title;
  status(cell, state);
  log.append(cell);
  cell.scrollIntoView({ block: "nearest" });
  return cell;
}
/** @param {HTMLElement} cell @param {string} text */
function status(cell, text) {
  /** @type {HTMLElement} */ (cell.querySelector(".status")).textContent = text;
}
/** @param {HTMLElement} cell @param {string} text @param {"done" | "failed"} [state] */
function finishCell(cell, text, state = "done") {
  cell.classList.remove("running");
  cell.classList.add(state);
  status(cell, text);
}
/** @param {HTMLElement} cell @param {string} message */
function failCell(cell, message) {
  finishCell(cell, "Failed", "failed");
  append(cell, "p", "error").textContent = message;
}
/** @param {string} message */
function alertCell(message) {
  const start = document.getElementById("start");
  if (start) start.remove();
  const cell = addCell("Couldn't finish", "");
  failCell(cell, message);
}
/**
 * Adds an element to a cell's body (or to any element), with trusted HTML when given.
 * @param {HTMLElement} parent @param {string} tag @param {string} className @param {string} [html]
 */
function append(parent, tag, className, html) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (html !== undefined) el.innerHTML = html;
  (parent.classList.contains("cell") ? /** @type {HTMLElement} */ (parent.querySelector(".body")) : parent).append(el);
  return el;
}
/** @param {string} label @param {string} text */
function stat(label, text) {
  return `<span class="stat">${escape(label)} <b>${escape(text)}</b></span>`;
}
/** @param {string} id @param {string} href @param {string} name */
function link(id, href, name) {
  const a = /** @type {HTMLAnchorElement} */ ($(id));
  a.href = href;
  a.download = name;
}
/** @param {string} text */
function label(text) {
  /** @type {HTMLElement} */ (go.querySelector("span")).textContent = text;
}
/** @param {number} usd */
function setCost(usd) {
  // A run stopped after the plan costs under a cent, which two decimals would show as $0.00.
  $("cost").textContent = `$${usd > 0 && usd < 0.01 ? usd.toFixed(3) : usd.toFixed(2)} so far`;
}
/** @param {string} id */
function value(id) {
  return /** @type {HTMLInputElement} */ ($(id)).value;
}
/** @param {string} url */
function keep(url) {
  blobs.push(url);
  return url;
}
/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
/** @param {string} text */
function escape(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// An error that a cell already shows, so it isn't shown a second time.
class Shown extends Error {}
