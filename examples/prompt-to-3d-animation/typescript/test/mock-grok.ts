// A local stand-in for the Grok API, for tests and for recording the demo without a key. It speaks the
// same wire format the SDK reads (checked against @grok/sdk's dist/stream.js, resources/videos.js, and
// resources/images.js): streamed `response.*` events for /v1/responses, a request id from
// /v1/videos/generations that /v1/videos/{id} reports on, and b64 images from /v1/images/generations.
//
// The plan and verdict bodies are written by hand in the shape the schemas ask for, because there was no
// key to record real ones. Costs follow the published prices (docs.grok.com/developers/models, read
// 2026-12-18): grok-4.7 $2 per million input tokens and $6 per million output tokens, images $0.04. Video
// at 720p is $0.14 a second, as the live API billed it on 2026-12-19 ($0.84 for 6 s), and -lite $0.03 a
// second ($0.15 for 5 s, billed the same day). Token counts are estimates: a token per four characters of request
// text, and 1,800 tokens per high-detail image.
//
//   node --experimental-strip-types test/mock-grok.ts [--port 4010] [--scenario pass]
import { readFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

// pass: everything works. retry: the first check fails and the second passes. retry-refused: the first
// check fails and the second video is refused. check-broken: the check errors. swapped: the check scores
// 75 but finds swapped limbs, which a new video can't fix. refuse, moderation, failed, slow, bad-plan:
// the video is refused, blocked, fails, never finishes, or the plan is malformed. framing: the first video
// has nobody in it, as when Imagine frames a jump so the body leaves the picture; framing-twice: both do.
// plan-declined: Grok declines the plan the way it did live on a violent move (reasoning that says why,
// then a plan with an empty prompt); plan-refusal: a refusal in place of the answer; not-a-person: the
// plan says the subject is an animal.
export type Scenario =
  | "pass" | "retry" | "stray-look" | "retry-refused" | "check-broken" | "swapped" | "refuse" | "moderation" | "failed" | "slow" | "bad-plan" | "framing" | "framing-twice"
  | "plan-declined" | "plan-refusal" | "not-a-person";
export type MockRequest = { method: string; path: string; body: any };

const FIXTURES = new URL("./fixtures/", import.meta.url);
const PRICE = { input: 2 / 1e6, output: 6 / 1e6, video: { "grok-imagine-video-1.5": 0.14, "grok-imagine-video-1.5-lite": 0.03 } as Record<string, number>, image: 0.04 };
const TICKS = 1e10;

export const PLAN = {
  name: "Jumping jacks",
  prompt:
    "A front view of one athletic man in a plain, evenly lit gym with a light wall and a blue floor, his whole body in frame from head to feet with room around him. The camera is locked off on a tripod at waist height: no pan, zoom, cut, or shake. He wears fitted dark shorts, no shirt, and bare feet. He stands still for a moment, then does four jumping jacks at a natural speed, arms going all the way overhead and feet jumping wide, then stands still. Photographic realism, no text, no slow motion.",
  view: "front",
  seconds: 6,
  loop: true,
  key_poses: [
    { at: 0.5, pose: "standing, arms at the sides" },
    { at: 1.2, pose: "feet wide, hands together overhead" },
    { at: 1.6, pose: "feet together, arms down" },
    { at: 5.5, pose: "standing still" },
  ],
};

const PARTS = ["head", "torso", "left_arm", "right_arm", "left_leg", "right_leg"];
export function verdict(score: number, problems: { kind: string; part: string; moments: number[]; detail: string }[] = [], retry = "") {
  return {
    parts: PARTS.map((part) => ({ part, score: Math.round(score / 10), note: score >= 60 ? "matches the person's pose" : "off in several moments" })),
    problems,
    score,
    summary: score >= 60 ? "The mannequin follows the jumps and arm swings closely." : "The person's feet leave the frame, so the legs are guessed in several moments.",
    retry_prompt: retry,
  };
}
const FAILING = verdict(
  45,
  [{ kind: "cropped", part: "left_leg", moments: [4, 5], detail: "The feet go out of the bottom of the frame when he bends down." }],
  `${PLAN.prompt} Frame him wider, with clear space below his feet, so his feet stay in view when he bends down.`,
);

// "full" is a 6 s, 24 fps, 720p clip like Imagine's output. "short" is 2.5 s at 12 fps, so tests that
// capture several takes finish in reasonable time on a slow machine.
export async function startMock(options: { port?: number; scenario?: Scenario; video?: "full" | "short" } = {}) {
  const state = { scenario: options.scenario ?? ("pass" as Scenario), requests: [] as MockRequest[], verdicts: 0, films: 0, videos: new Map<string, { polls: number; model: string; seconds: number; film: number }>() };
  const video = await readFile(new URL(options.video === "short" ? "jumping-jacks-short.mp4" : "jumping-jacks.mp4", FIXTURES));
  const image = await readFile(new URL("reference.jpg", FIXTURES));
  const empty = await readFile(new URL("no-person.mp4", FIXTURES));
  let base = "";

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = req.method === "POST" ? await readJson(req) : null;
    if (url.pathname.startsWith("/v1/")) state.requests.push({ method: req.method ?? "GET", path: url.pathname, body });
    try {
      if (url.pathname === "/__scenario" && req.method === "POST") {
        Object.assign(state, { scenario: body.scenario, requests: [], verdicts: 0, films: 0 });
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/__requests") return json(res, 200, state.requests);
      if (!/^Bearer \S+/.test(req.headers.authorization ?? "") && url.pathname.startsWith("/v1/")) return json(res, 401, { code: "unauthenticated", error: "No API key" });
      if (url.pathname === "/v1/responses" && req.method === "POST") return respond(res, body);
      if (url.pathname === "/v1/videos/generations" && req.method === "POST") return startVideo(res, body);
      if (url.pathname.startsWith("/v1/videos/") && req.method === "GET") return pollVideo(res, decodeURIComponent(url.pathname.slice(11)));
      if (url.pathname === "/v1/images/generations" && req.method === "POST") {
        return json(res, 200, { data: [{ b64_json: image.toString("base64"), mime_type: "image/jpeg" }], usage: { cost_in_usd_ticks: Math.round(PRICE.image * TICKS) } });
      }
      if (url.pathname.startsWith("/media/")) {
        const film = state.videos.get(url.pathname.slice(7).replace(/\.mp4$/, ""))?.film ?? 0;
        const clip = state.scenario === "framing-twice" || (state.scenario === "framing" && film === 1) ? empty : video;
        return void res.writeHead(200, { "content-type": "video/mp4", "content-length": clip.length }).end(clip);
      }
      json(res, 404, { error: "Not found" });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Streams a response the way the API does: created, reasoning, the JSON text in pieces, completed.
  function respond(res: ServerResponse, body: any) {
    const format = body?.text?.format?.name;
    let answer: unknown;
    if (format === "shot_plan") {
      const plan = { ...PLAN, declined: "", not_a_person: "" };
      if (state.scenario === "bad-plan") answer = { name: 5 };
      else if (state.scenario === "plan-declined") answer = { ...plan, name: "", prompt: "", key_poses: [] };
      else if (state.scenario === "not-a-person") answer = { ...plan, name: "Cat jump", prompt: "", not_a_person: "A cat is an animal, not a person." };
      else answer = plan;
    }
    else if (format === "capture_verdict") {
      state.verdicts++;
      if (state.scenario === "check-broken") return json(res, 503, { code: "service_unavailable", error: "The model is overloaded." });
      // Each take is judged three times, so "retry" fails every look at take 1, and "stray-look" fails
      // only the first.
      if ((state.scenario === "retry" || state.scenario === "retry-refused") && state.verdicts <= 3) answer = FAILING;
      else if (state.scenario === "stray-look" && state.verdicts === 1) answer = FAILING;
      else if (state.scenario === "swapped") answer = verdict(75, [{ kind: "swapped_limbs", part: "left_leg", moments: [2, 3], detail: "The mannequin's legs are swapped." }]);
      else answer = verdict(82);
    } else return json(res, 400, { code: "invalid_argument", error: `Unexpected format ${format}` });

    const text = JSON.stringify(answer);
    const images = JSON.stringify(body.input).match(/data:image\//g)?.length ?? 0;
    const input = Math.ceil(JSON.stringify(body.input).replace(/data:image\/[^"]+/g, "").length / 4) + images * 1800;
    const reasoning = format === "shot_plan" ? 900 : 300;
    const output = Math.ceil(text.length / 4) + reasoning;
    const usage = {
      input_tokens: input,
      output_tokens: output,
      total_tokens: input + output,
      output_tokens_details: { reasoning_tokens: reasoning },
      cost_in_usd_ticks: Math.round((input * PRICE.input + output * PRICE.output) * TICKS),
    };
    const id = `resp_mock_${state.requests.length}`;
    const content = format === "shot_plan" && state.scenario === "plan-refusal" ? [{ type: "refusal", refusal: "I can't help plan a video of someone being killed." }] : [{ type: "output_text", text, annotations: [] }];
    const response = { id, object: "response", status: "completed", model: body.model, output: [{ type: "message", role: "assistant", status: "completed", content }], usage };
    if (!body.stream) return json(res, 200, response);
    res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": id });
    const send = (event: object) => res.write(`event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: "response.created", response: { ...response, status: "in_progress", output: [] } });
    for (const piece of ["Working out the camera framing", " and which view shows the move."]) send({ type: "response.reasoning_text.delta", delta: piece });
    if (content[0].type === "output_text") for (let i = 0; i < text.length; i += 80) send({ type: "response.output_text.delta", delta: text.slice(i, i + 80) });
    send({ type: "response.completed", response });
    res.end();
  }

  function startVideo(res: ServerResponse, body: any) {
    if (state.scenario === "refuse" || (state.scenario === "retry-refused" && state.films >= 1)) return json(res, 400, { code: "invalid_argument", error: "The prompt was rejected by content moderation." });
    if (typeof body?.prompt !== "string" || !(body.duration >= 1 && body.duration <= 15)) return json(res, 422, { code: "invalid_argument", error: "Bad video request" });
    state.films++;
    const id = `vid_mock_${state.videos.size + 1}`;
    state.videos.set(id, { polls: 0, model: body.model, seconds: body.duration, film: state.films });
    json(res, 200, { request_id: id });
  }

  function pollVideo(res: ServerResponse, id: string) {
    const job = state.videos.get(id);
    if (!job) return json(res, 404, { code: "not_found", error: "Unknown request id" });
    job.polls++;
    const needed = state.scenario === "slow" ? 1e9 : 3;
    if (job.polls < needed) return json(res, 200, { status: "pending", progress: Math.min(99, job.polls * 33) });
    const cost = { cost_in_usd_ticks: Math.round((PRICE.video[job.model] ?? 0.14) * job.seconds * TICKS) };
    if (state.scenario === "failed") return json(res, 200, { status: "failed", error: { code: "internal_error", message: "The render failed." } });
    if (state.scenario === "moderation") return json(res, 200, { status: "done", progress: 100, model: job.model, usage: cost, video: { duration: job.seconds, respect_moderation: false, url: null } });
    json(res, 200, { status: "done", progress: 100, model: job.model, usage: cost, video: { duration: job.seconds, respect_moderation: true, url: `${base}/media/${id}.mp4` } });
  }

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url: `${base}/v1`,
    origin: base,
    state,
    setScenario: (scenario: Scenario) => Object.assign(state, { scenario, requests: [], verdicts: 0, films: 0 }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function readJson(req: IncomingMessage): Promise<any> {
  const raw = (await buffer(req)).toString();
  return raw ? JSON.parse(raw) : null;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1];
  const mock = await startMock({
    port: process.argv.includes("--port") ? Number(arg("port")) : 4010,
    scenario: (process.argv.includes("--scenario") ? arg("scenario") : "pass") as Scenario,
    video: process.argv.includes("--short") ? "short" : "full",
  });
  console.log(`Mock Grok API at ${mock.url} (scenario: ${mock.state.scenario})`);
}
