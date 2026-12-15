import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { parseUnifiedDiff } from "./diff.ts";
import { SAMPLE_REPO_DIR, getSampleDiff, loadSampleDiffs, runDemoReview } from "./fixtures.ts";
import { formatMarkdownReport } from "./format.ts";
import { DEFAULT_EFFORT, DEFAULT_MODEL, type GrokClientLike, REASONING_EFFORTS, type ReasoningEffort, type ReviewEvents, type ReviewOptions, type ReviewResult, reviewDiff } from "./reviewer.ts";

export const DEFAULT_PORT = Number(process.env.PORT ?? 3000);
export const MAX_DIFF_BYTES = 200_000;
const MAX_BODY_BYTES = MAX_DIFF_BYTES + 16_384;
const PAGE = new URL("../public/index.html", import.meta.url);

type PendingRun = { diffText: string; sampleId?: string; prTitle?: string; repoRoot: string | null; effort: ReasoningEffort; demo: boolean; createdAt: number };
export type AppServerOptions = { client?: GrokClientLike; reviewRunner?: (opts: ReviewOptions) => Promise<ReviewResult>; repoRoot?: string | null; hasApiKey?: () => boolean };
export type AppServer = { server: Server; close: () => Promise<void> };

export function createAppServer(options: AppServerOptions = {}): AppServer {
  const pending = new Map<string, PendingRun>();
  const active = new Set<AbortController>();
  const runLive = options.reviewRunner ?? reviewDiff;
  const hasKey = options.hasApiKey ?? (() => Boolean(process.env.XAI_API_KEY || process.env.GROK_API_KEY));

  const server = createServer((req, res) => {
    void route(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: err instanceof Error ? err.message : "Internal server error" });
      else if (!res.writableEnded) res.end();
    });
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/" && req.method === "GET") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(await readFile(PAGE)); return; }
    if (url.pathname === "/api/health" && req.method === "GET") return json(res, 200, { ok: true });
    if (url.pathname === "/api/setup" && req.method === "GET") {
      return json(res, 200, { model: DEFAULT_MODEL, efforts: REASONING_EFFORTS, defaultEffort: DEFAULT_EFFORT, hasApiKey: hasKey(), maxDiffBytes: MAX_DIFF_BYTES, samples: await loadSampleDiffs() });
    }
    if (url.pathname === "/api/runs" && req.method === "POST") return createRun(req, res);
    if (url.pathname === "/api/events" && req.method === "GET") return streamRun(url.searchParams.get("run") ?? "", res);
    json(res, 404, { error: "Not found" });
  }

  async function createRun(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = await readJsonBody(req, MAX_BODY_BYTES);
    if (!parsed.ok) return json(res, parsed.status, { error: parsed.error });
    const body = parsed.value;

    const sampleId = typeof body.sampleId === "string" && body.sampleId.trim() ? body.sampleId.trim() : undefined;
    let diffText = typeof body.diff === "string" ? body.diff : "";
    let prTitle = typeof body.title === "string" ? body.title.trim() : undefined;
    let repoRoot = options.repoRoot ?? null;
    if (sampleId) {
      const sample = await getSampleDiff(sampleId);
      if (!sample) return json(res, 400, { error: `Unknown sample "${sampleId}".` });
      if (!diffText.trim()) diffText = sample.diff;
      if (!prTitle) prTitle = sample.title;
      if (options.repoRoot === undefined) repoRoot = SAMPLE_REPO_DIR;
    }

    if (!diffText.trim()) return json(res, 400, { error: "Paste a unified diff or choose a sample first." });
    if (Buffer.byteLength(diffText, "utf8") > MAX_DIFF_BYTES) return json(res, 413, { error: `Diff exceeds ${MAX_DIFF_BYTES} bytes.` });
    if (!parseUnifiedDiff(diffText).files.length) return json(res, 400, { error: "Input does not look like a unified git diff." });

    const effort = typeof body.effort === "string" ? body.effort : DEFAULT_EFFORT;
    if (!REASONING_EFFORTS.includes(effort as ReasoningEffort)) return json(res, 400, { error: `Invalid effort "${effort}".` });
    const demo = body.demo === true;
    if (!demo && !hasKey() && !options.client && !options.reviewRunner) return json(res, 400, { error: "XAI_API_KEY is not set. Export XAI_API_KEY or enable Demo mode." });

    for (const [k, v] of pending) if (v.createdAt < Date.now() - 600_000) pending.delete(k);
    while (pending.size >= 100) pending.delete(pending.keys().next().value!);
    const id = randomUUID();
    pending.set(id, { diffText, sampleId, prTitle, repoRoot, effort: effort as ReasoningEffort, demo, createdAt: Date.now() });
    json(res, 200, { id });
  }

  async function streamRun(id: string, res: ServerResponse): Promise<void> {
    const run = pending.get(id);
    if (!run) return json(res, 404, { error: "Run not found or already consumed." });
    pending.delete(id);

    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
    const emit = (event: string, data: object) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
    const abort = new AbortController();
    active.add(abort);
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });

    const started = Date.now();
    const on: ReviewEvents = {
      start: ({ model, effort, diff }) => emit("start", {
        model, effort, demo: run.demo, totalAdded: diff.totalAdded, totalRemoved: diff.totalRemoved,
        files: diff.files.map(({ path, status, added, removed, hunks, binary }) => ({ path, status, added, removed, hunks: hunks.length, binary })),
      }),
      turn: (turn) => emit("turn", { turn }),
      reasoning: (text) => emit("reasoning", { text }),
      toolCall: (call) => emit("tool_call", call),
      toolResult: (result) => emit("tool_result", result),
      draft: (partial) => emit("draft", partial),
      usage: (turn, totals) => emit("usage", {
        turn: { ...turn, cachePct: turn.inputTokens ? Math.round((turn.cachedTokens / turn.inputTokens) * 100) : 0 },
        totals: { ...totals, cachePct: totals.inputTokens ? Math.round((totals.cachedTokens / totals.inputTokens) * 100) : 0 },
      }),
    };

    try {
      const result = run.demo
        ? await runDemoReview({ diffText: run.diffText, sampleId: run.sampleId, repoRoot: run.repoRoot, effort: run.effort, on, signal: abort.signal })
        : await runLive({ diffText: run.diffText, repoRoot: run.repoRoot, prTitle: run.prTitle, effort: run.effort, client: options.client, on, signal: abort.signal });
      emit("done", { ...result, markdown: formatMarkdownReport(result), seconds: Number(((Date.now() - started) / 1000).toFixed(1)) });
    } catch (err) {
      abort.abort();
      if (!res.writableEnded && !(err instanceof Error && err.name === "AbortError")) emit("failure", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      active.delete(abort);
      if (!res.writableEnded) res.end();
    }
  }

  return {
    server,
    close: async () => { active.forEach((a) => a.abort()); active.clear(); await new Promise<void>((done) => server.close(() => done())); },
  };
}

// Reads a bounded JSON body and catches mid-upload disconnects so an aborted upload cannot crash Node 22+.
async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const len = req.headers["content-length"];
  if (len !== undefined && (!Number.isFinite(Number(len)) || Number(len) < 0)) return { ok: false, status: 400, error: "Invalid Content-Length." };
  if (len !== undefined && Number(len) > maxBytes) return { ok: false, status: 413, error: `Body exceeds ${maxBytes} bytes.` };

  let raw: Buffer;
  try {
    raw = await new Promise<Buffer>((resolveBuf, rejectBuf) => {
      const chunks: Buffer[] = [];
      let total = 0, settled = false;
      const cleanup = () => { req.off("data", onData).off("end", onEnd).off("error", onError).off("aborted", onAbort).off("close", onClose); };
      const fail = (err: Error) => { if (!settled) { settled = true; cleanup(); rejectBuf(err); } };
      const onData = (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        if ((total += buf.length) > maxBytes) fail(Object.assign(new Error(`Body exceeds ${maxBytes} bytes.`), { code: "TOO_LARGE" }));
        else chunks.push(buf);
      };
      const onEnd = () => { if (!settled) { settled = true; cleanup(); resolveBuf(Buffer.concat(chunks, total)); } };
      const onError = (err: Error) => fail(err);
      const onAbort = () => fail(new Error("Client aborted."));
      const onClose = () => { if (!req.complete) fail(new Error("Connection closed early.")); };
      req.on("data", onData).on("end", onEnd).on("error", onError).on("aborted", onAbort).on("close", onClose);
    });
  } catch (err) {
    const tooLarge = (err as { code?: string })?.code === "TOO_LARGE";
    return { ok: false, status: tooLarge ? 413 : 400, error: tooLarge ? `Body exceeds ${maxBytes} bytes.` : "Request closed before body finished." };
  }
  if (!raw.length) return { ok: false, status: 400, error: "Request body is empty." };
  try {
    const val: unknown = JSON.parse(raw.toString("utf8"));
    return val && typeof val === "object" && !Array.isArray(val) ? { ok: true, value: val as Record<string, unknown> } : { ok: false, status: 400, error: "Body must be a JSON object." };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON." };
  }
}

const json = (res: ServerResponse, status: number, body: unknown) => { if (!res.writableEnded) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const app = createAppServer();
  app.server.listen(DEFAULT_PORT, "127.0.0.1", () => console.log(`Open http://localhost:${DEFAULT_PORT}`));
  const stop = () => void app.close().finally(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
