import { randomUUID } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { extname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import {
  type Cost,
  type FilmMode,
  LIMITS,
  type ShotPlan,
  type Verdict,
  VIDEO_MODELS,
  type VideoModel,
  filmMove,
  checkTake,
  isFramingError,
  passes,
  planShot,
  retryPlan,
  shouldRefilm,
} from "./animation.ts";
import { ENV_FILE, hasApiKey, outputDir, slugify } from "./files.ts";
import { sniffVideo } from "./media.ts";
import { ensurePoseModel } from "./model.ts";
import { MAX_UPLOAD_BYTES } from "./pipeline.ts";
import { CSP, allowedHost, sendFile, staticPath } from "./static.ts";

// The web app. The browser does the capture, the retargeting, and the export (public/motion/), and this
// server does everything that needs the API key: planning, filming, and the check. The key never leaves
// the server. Each step streams to the page as server-sent events, and every call to the API gets an
// AbortSignal that fires when the page closes the request, which is what Stop does.

const PORT = Number(process.env.PORT || 3000);
if (!(Number.isInteger(PORT) && PORT > 0 && PORT < 65536)) {
  console.error(`PORT has to be a port number from 1 to 65535, like PORT=3001 npm run web (it's "${process.env.PORT}").`);
  process.exit(1);
}
const MAX_SHEET_BYTES = 8 * 1024 * 1024;
const MAX_GLB_BYTES = 80 * 1024 * 1024;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_RUNS = 50;

type Take = { take: number; prompt: string | null; requestId: string | null; video: string; uncaptured?: string; verdict?: Verdict; looks?: number[]; passed?: boolean; checking?: boolean; checked?: boolean; motion?: Record<string, number | boolean | null> };
type Run = { id: string; move: string; dir: string; slug: string; plan: ShotPlan | null; options: { mode: FilmMode | "uploaded video"; model: VideoModel | null; style?: string }; takes: Take[]; costs: Cost[]; retriesLeft: number; busy: boolean };
const runs = new Map<string, Run>();
// A secret for this server's lifetime, written into the page it serves. The API steps require it, and a
// page on another site can't read this one to learn it, even in browsers that don't send Sec-Fetch-Site.
const TOKEN = randomUUID();
// The URL and path of every file a run saved. The server serves these files and nothing else from output/.
const files = new Map<string, string>();

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  // The API steps cost money, so only this app's own page may call them. A page on another site open in
  // the same browser could otherwise start a run with a plain <img> or EventSource request to localhost,
  // and a domain that resolves to 127.0.0.1 (DNS rebinding) would look same-origin to the browser.
  if (!allowedHost(req.headers.host, PORT)) return reply(res, 421, "This server only answers on localhost.");
  const site = req.headers["sec-fetch-site"];
  if (url.pathname.startsWith("/api/") && ((site !== undefined && site !== "same-origin" && site !== "none") || url.searchParams.get("token") !== TOKEN)) {
    return reply(res, 403, "Only this app's page can call its API.");
  }
  try {
    if (url.pathname === "/" || url.pathname === "/index.html") return await sendPage(res);
    const stream = (req.headers.accept ?? "").includes("text/event-stream");
    if (url.pathname === "/api/run") return await startRun(url.searchParams, res, stream);
    if (url.pathname === "/api/retry") return await retry(url.searchParams, res, stream);
    if (url.pathname === "/api/upload" && req.method === "POST") return await upload(req, url.searchParams, res);
    if (url.pathname === "/api/check" && req.method === "POST") return await check(req, url.searchParams, res);
    if (url.pathname === "/api/save" && req.method === "POST") return await save(req, url.searchParams, res);
    const saved = files.get(url.pathname);
    if (saved) return await sendFile(req, res, saved);
    const path = staticPath(url.pathname);
    if (path) {
      if (path.endsWith(".html")) res.setHeader("content-security-policy", CSP);
      return await sendFile(req, res, path);
    }
    reply(res, 404, "Not found");
  } catch (error) {
    if (!res.headersSent) reply(res, 500, error instanceof Error ? error.message : String(error));
    else res.end();
  }
});

// The page, with this server's token in it.
async function sendPage(res: ServerResponse): Promise<void> {
  const page = (await readFile(new URL("../public/index.html", import.meta.url), "utf8")).replace('<meta name="api-token" content="">', `<meta name="api-token" content="${TOKEN}">`);
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP, "cache-control": "no-store" }).end(page);
}

// An error before a stream starts. The page's EventSource can't read a status line, so it gets the
// message as a failure event; anything else gets the status.
function refuse(res: ServerResponse, stream: boolean, status: number, text: string): void {
  if (!stream) return reply(res, status, text);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.end(`event: failure\ndata: ${JSON.stringify({ message: text })}\n\n`);
}

if (!hasApiKey()) console.warn(`No XAI_API_KEY is set, so runs will fail. Put it in ${ENV_FILE} as XAI_API_KEY=your-key (or export it), then restart.`);
await ensurePoseModel((line) => console.log(line));
server.once("error", (error: NodeJS.ErrnoException) => {
  // The usual one is another server (or an earlier run of this one) on the same port.
  if (error.code === "EADDRINUSE") console.error(`Port ${PORT} is already in use. Stop whatever is using it, or pick another port: PORT=3001 npm run web`);
  else if (error.code === "EACCES") console.error(`This user isn't allowed to listen on port ${PORT}. Pick another: PORT=3001 npm run web`);
  else console.error(`The server couldn't start: ${error.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => console.log(`Open http://localhost:${PORT}`));

// Plans and films a move, streaming each step. The page captures the video when it arrives.
async function startRun(params: URLSearchParams, res: ServerResponse, stream: boolean): Promise<void> {
  const move = (params.get("move") ?? "").trim();
  const style = (params.get("style") ?? "").trim();
  const seconds = Number(params.get("seconds") || 0);
  const mode = params.get("mode") === "reference" ? "reference" : "text";
  const model = (VIDEO_MODELS as readonly string[]).includes(params.get("model") ?? "") ? (params.get("model") as VideoModel) : VIDEO_MODELS[0];
  if (!move || move.length > LIMITS.maxMoveLength) return refuse(res, stream, 400, `Describe the move in 1 to ${LIMITS.maxMoveLength} characters.`);
  if (style.length > LIMITS.maxStyleLength) return refuse(res, stream, 400, `Keep the style under ${LIMITS.maxStyleLength} characters.`);
  if (seconds && !(Number.isInteger(seconds) && seconds >= LIMITS.minSeconds && seconds <= LIMITS.maxSeconds)) return refuse(res, stream, 400, `The length has to be ${LIMITS.minSeconds} to ${LIMITS.maxSeconds} seconds.`);

  const { emit, signal } = events(res);
  const run = newRun(move, { mode, model, style: style || undefined });
  try {
    emit("step", { step: "plan" });
    const { plan } = await planShot(move, { style: style || undefined, seconds: seconds || undefined }, { reasoning: (text) => emit("reasoning", { text }), cost: (cost) => spend(run, cost, emit) }, signal);
    run.plan = plan;
    run.dir = await outputDir("output", plan.name);
    run.slug = slugify(plan.name);
    await writeFile(join(run.dir, "plan.json"), JSON.stringify(plan, null, 2));
    emit("plan", { run: run.id, plan, retries: run.retriesLeft });
    await film(run, emit, signal);
  } catch (error) {
    if (!signal.aborted) emit("failure", { message: message(error) });
  }
  res.end();
}

// Films the next take of a run whose check failed, or (framing=<the capture's message>) of a run whose take
// the page couldn't capture because pose tracking lost the body, before any check was paid for. Either way it's
// the same single retry: the server keeps count, so the page can't ask for more.
async function retry(params: URLSearchParams, res: ServerResponse, stream: boolean): Promise<void> {
  const run = runs.get(params.get("run") ?? "");
  const last = run?.takes.at(-1);
  const framing = params.get("framing")?.slice(0, 300) ?? "";
  if (framing && !isFramingError(framing)) return refuse(res, stream, 400, "A framing retry needs the capture's message.");
  if (!run || !run.plan || !last || (framing ? last.checked || last.checking : !last.verdict)) return refuse(res, stream, 404, "Not found");
  if (run.retriesLeft < 1 || (last.verdict && (last.passed || !shouldRefilm(last.verdict)))) return refuse(res, stream, 409, "This run has no retries left.");
  if (run.busy) return refuse(res, stream, 409, "This run is already filming.");
  run.retriesLeft--;
  if (framing) {
    last.uncaptured = framing;
    // The take can't be checked any more, so a page can't pay for a check on a take it gave up on.
    last.checked = true;
  }
  const { emit, signal } = events(res);
  try {
    run.plan = retryPlan(run.plan, last.verdict ?? null);
    emit("plan", { run: run.id, plan: run.plan, retries: run.retriesLeft });
    await film(run, emit, signal);
  } catch (error) {
    if (!signal.aborted) emit("failure", { message: message(error) });
  }
  res.end();
}

async function film(run: Run, emit: Emit, signal: AbortSignal): Promise<void> {
  const plan = run.plan as ShotPlan;
  const take = run.takes.length + 1;
  run.busy = true;
  try {
    emit("step", { step: "film", take });
    const filmed = await filmMove(
      plan,
      { mode: run.options.mode === "reference" ? "reference" : "text", model: run.options.model ?? undefined },
      {
        cost: (cost) => spend(run, cost, emit),
        reference: (image) => {
          const name = `take-${take}-reference.jpg`;
          // The picture is a nice-to-have on the page. Failing to save it mustn't stop the run.
          writeFile(join(run.dir, name), image).then(
            () => emit("reference", { url: serve(run, name) }),
            () => {},
          );
        },
        started: (requestId) => emit("started", { requestId, seconds: plan.seconds }),
        progress: (percent) => emit("progress", { percent }),
      },
      signal,
    );
    const name = `take-${take}.mp4`;
    await writeFile(join(run.dir, name), filmed.video);
    run.takes.push({ take, prompt: plan.prompt, requestId: filmed.requestId, video: name });
    emit("video", { run: run.id, take, url: serve(run, name), name: plan.name, loop: plan.loop });
  } finally {
    run.busy = false;
  }
}

// "Use your own video": the page uploads an MP4 or WebM, and the run starts at the capture.
async function upload(req: IncomingMessage, params: URLSearchParams, res: ServerResponse): Promise<void> {
  // Node never reads a body past its Content-Length, so checking the header caps the upload.
  if (!(Number(req.headers["content-length"]) <= MAX_UPLOAD_BYTES)) return reply(res, 413, `A video can be at most ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
  const move = (params.get("move") ?? "").trim().slice(0, LIMITS.maxMoveLength) || "My move";
  let bytes: Buffer;
  try {
    bytes = await buffer(req);
  } catch {
    // The page went away mid-upload. Left unhandled, the rejection would stop the server.
    return void res.destroy();
  }
  const kind = sniffVideo(bytes);
  if (!kind) return reply(res, 415, "The video has to be an MP4 or WebM file.");
  const run = newRun(move, { mode: "uploaded video", model: null });
  run.retriesLeft = 0;
  run.dir = await outputDir("output", move);
  run.slug = slugify(move);
  const name = `upload.${kind}`;
  await writeFile(join(run.dir, name), bytes);
  run.takes.push({ take: 1, prompt: null, requestId: null, video: name });
  json(res, 200, { run: run.id, take: 1, url: serve(run, name), name: move, loop: params.get("loop") === "true" });
}

// The check: the page sends the contact sheet it rendered and the numbers it measured, and Grok compares.
async function check(req: IncomingMessage, params: URLSearchParams, res: ServerResponse): Promise<void> {
  const run = runs.get(params.get("run") ?? "");
  const take = run?.takes.find((t) => t.take === Number(params.get("take")));
  if (!run || !take) return reply(res, 404, "Not found");
  // One paid check per take, counted here rather than trusted to the page. The take is marked before
  // the body is read, so two requests at once can't both get through, and a check that was sent to the
  // API stays counted even if it failed (it may have been billed); the run then saves unchecked.
  if (take.checked || take.checking) return reply(res, 409, "This take has already been checked.");
  if (!(Number(req.headers["content-length"]) <= MAX_SHEET_BYTES)) return reply(res, 413, "The contact sheet is too large.");
  take.checking = true;
  let sheet: Buffer;
  try {
    sheet = await buffer(req);
  } catch (error) {
    take.checking = false;
    throw error;
  }
  if (sheet.subarray(0, 8).toString("latin1") !== "\x89PNG\r\n\x1a\n") {
    take.checking = false;
    return reply(res, 415, "The contact sheet has to be a PNG.");
  }
  const measured = {
    fullBody: finite(params.get("fullBody"), 0, 1),
    noiseDegPerSecond: finite(params.get("noise"), 0, 10_000),
    footSlideAfterCm: finite(params.get("slide"), 0, 1000),
  };
  if (Object.values(measured).some((v) => v === undefined)) {
    take.checking = false;
    return reply(res, 400, "Send the measured numbers with the contact sheet.");
  }
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  take.checked = true;
  try {
    const costs: Cost[] = [];
    const { verdict, looks } = await checkTake(new Blob([new Uint8Array(sheet)], { type: "image/png" }), run.plan?.name ?? run.move, measured as { fullBody: number; noiseDegPerSecond: number; footSlideAfterCm: number }, abort.signal, {
      cost: (cost) => {
        run.costs.push(cost);
        costs.push(cost);
      },
    });
    const cost = { step: "check", model: costs[0]?.model ?? "", usd: costs.reduce((sum, c) => sum + c.usd, 0) };
    take.verdict = verdict;
    take.looks = looks;
    take.passed = passes(verdict);
    take.motion = { fullBody: measured.fullBody ?? null, noiseDegPerSecond: measured.noiseDegPerSecond ?? null, footSlideAfterCm: measured.footSlideAfterCm ?? null };
    await writeFile(join(run.dir, `take-${take.take}-check.png`), sheet);
    json(res, 200, { verdict, looks, passed: take.passed, cost, totalUsd: total(run), canRetry: !take.passed && shouldRefilm(verdict) && run.retriesLeft > 0 && run.plan !== null });
  } catch (error) {
    if (abort.signal.aborted) return;
    // A check can fail after it was paid for, so the page gets the running total either way.
    res.setHeader("x-total-usd", String(total(run)));
    reply(res, 502, message(error));
  } finally {
    take.checking = false;
  }
}

// Saves what the page made: the GLB, the BVH, and the report, next to the video in output/<move>/.
async function save(req: IncomingMessage, params: URLSearchParams, res: ServerResponse): Promise<void> {
  const run = runs.get(params.get("run") ?? "");
  const kind = params.get("kind");
  if (!run) return reply(res, 404, "Not found");
  const limit = kind === "glb" ? MAX_GLB_BYTES : MAX_TEXT_BYTES;
  if (!(Number(req.headers["content-length"]) <= limit)) return reply(res, 413, "That file is too large.");
  const body = await buffer(req);
  let name: string;
  let bytes: Uint8Array | string = body;
  if (kind === "glb") {
    if (body.readUInt32LE(0) !== 0x46546c67) return reply(res, 415, "That isn't a GLB.");
    name = `${run.slug}.glb`;
  } else if (kind === "bvh") {
    if (!body.subarray(0, 9).toString().startsWith("HIERARCHY")) return reply(res, 415, "That isn't a BVH.");
    name = `${run.slug}.bvh`;
  } else if (kind === "report") {
    // The page's numbers go in under "motion", next to what the server knows: the plan, takes, and costs.
    let motion: unknown;
    try {
      motion = JSON.parse(body.toString());
    } catch {
      return reply(res, 400, "The report isn't JSON.");
    }
    // The kept take's video and contact sheet are copied to video.mp4 (or .webm) and check.png, the same
    // names terminal mode uses.
    const kept = run.takes.find((t) => t.take === (motion as { keptTake?: unknown })?.keptTake) ?? run.takes[0];
    if (kept) {
      await copyFile(join(run.dir, kept.video), join(run.dir, `video${extname(kept.video)}`));
      if (kept.verdict) await copyFile(join(run.dir, `take-${kept.take}-check.png`), join(run.dir, "check.png")).catch(() => {});
    }
    name = "report.json";
    bytes = JSON.stringify(
      { move: run.move, name: run.plan?.name ?? run.move, settings: run.options, plan: run.plan, takes: run.takes, motion, costs: run.costs, totalUsd: total(run) },
      null,
      2,
    );
  } else {
    return reply(res, 400, "Save a glb, bvh, or report.");
  }
  await writeFile(join(run.dir, name), bytes);
  json(res, 200, { url: serve(run, name), path: join(run.dir, name) });
}

type Emit = (event: string, data: object) => void;

function events(res: ServerResponse): { emit: Emit; signal: AbortSignal } {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  // Stop the API calls if the page is closed or Stop is clicked. A video that has started keeps rendering
  // and is billed anyway, because the API can't cancel one.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });
  const emit: Emit = (event, data) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  return { emit, signal: abort.signal };
}

function newRun(move: string, options: Run["options"]): Run {
  // Old runs are forgotten, oldest first, with the URLs of their files, so the server's memory stays
  // bounded. The files themselves stay in output/.
  while (runs.size >= MAX_RUNS) {
    const oldest = runs.keys().next().value as string;
    runs.delete(oldest);
    for (const url of files.keys()) if (url.startsWith(`/files/${oldest}/`)) files.delete(url);
  }
  const run: Run = { id: randomUUID(), move, dir: "", slug: slugify(move), plan: null, options, takes: [], costs: [], retriesLeft: LIMITS.maxRetries, busy: false };
  runs.set(run.id, run);
  return run;
}

function serve(run: Run, name: string): string {
  const url = `/files/${run.id}/${name}`;
  files.set(url, join(run.dir, name));
  return url;
}

function spend(run: Run, cost: Cost, emit: Emit) {
  run.costs.push(cost);
  emit("cost", { cost, totalUsd: total(run) });
}

function total(run: Run): number {
  return run.costs.reduce((sum, cost) => sum + cost.usd, 0);
}

function finite(raw: string | null, min: number, max: number): number | undefined {
  const value = Number(raw);
  return raw !== null && raw !== "" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

// Only the message reaches the page: never a stack, a request body, or a header.
function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // The SDK's own wording ("SpaceXSI: apiKey is missing ...") doesn't say where this app reads the key.
  if (/apiKey is missing/.test(text)) return `No XAI_API_KEY is set. Put it in ${ENV_FILE} as XAI_API_KEY=your-key, then restart the server.`;
  return text;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function reply(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(body);
}

