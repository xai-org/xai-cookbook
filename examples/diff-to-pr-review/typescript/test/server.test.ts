import assert from "node:assert/strict";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { parseUnifiedDiff } from "../src/diff.ts";
import { getSampleDiff } from "../src/fixtures.ts";
import type { ReviewOptions, ReviewResult } from "../src/reviewer.ts";
import { type AppServer, MAX_DIFF_BYTES, createAppServer } from "../src/server.ts";

async function startServer(options: Parameters<typeof createAppServer>[0] = {}): Promise<{
  app: AppServer;
  baseUrl: string;
  port: number;
}> {
  const app = createAppServer(options);
  await new Promise<void>((resolve) => {
    app.server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = app.server.address() as AddressInfo;
  return { app, baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

function parseSseEvents(raw: string): Array<{ event: string; data: unknown }> {
  const out: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      out.push({ event, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return out;
}

test("HTTP server serves UI, health, setup without leaking API keys, and validates POST /api/runs", async () => {
  const prevKey = process.env.XAI_API_KEY;
  const sentinel = "test-placeholder-secret-value";
  process.env.XAI_API_KEY = sentinel;

  const { app, baseUrl } = await startServer();
  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await htmlRes.text(), /Diff to PR Review/);

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    const setupText = await (await fetch(`${baseUrl}/api/setup`)).text();
    assert.equal(setupText.includes(sentinel), false, "Server must never expose XAI_API_KEY");
    const setup = JSON.parse(setupText) as { hasApiKey: boolean; model: string; samples: unknown[] };
    assert.equal(setup.hasApiKey, true);
    assert.equal(setup.model, "grok-4.7");
    assert.equal(setup.samples.length, 3);

    // Invalid JSON -> 400
    const badJson = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    });
    assert.equal(badJson.status, 400);

    // Empty diff -> 400
    const emptyDiff = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diff: "   ", demo: true }),
    });
    assert.equal(emptyDiff.status, 400);

    // Non-diff text -> 400
    const notADiff = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diff: "hello world", demo: true }),
    });
    assert.equal(notADiff.status, 400);

    // Oversized body -> 413
    const huge = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diff: "x".repeat(MAX_DIFF_BYTES + 20_000), demo: true }),
    });
    assert.equal(huge.status, 413);
  } finally {
    if (prevKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = prevKey;
    await app.close();
  }
});

test("HTTP server survives abrupt mid-upload client disconnect without crashing", async () => {
  const { app, baseUrl, port } = await startServer();
  try {
    await new Promise<void>((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        // Claim a 5000-byte body, send 15 bytes, then abruptly destroy the TCP socket.
        socket.write("POST /api/runs HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5000\r\n\r\n{\"diff\":\"parti");
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 20);
      });
    });

    // Give the server a tick to process the closed socket, then verify it is still healthy.
    await new Promise((r) => setTimeout(r, 30));
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  } finally {
    await app.close();
  }
});

test("SSE endpoint streams review events, consumes run token once, and propagates client AbortSignal", async () => {
  const sample = (await getSampleDiff("auth-token-bypass"))!;

  // 1. Happy path + one-shot consumption
  const { app, baseUrl } = await startServer({ hasApiKey: () => false });
  try {
    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sampleId: "auth-token-bypass", effort: "low", demo: true }),
    });
    assert.equal(createRes.status, 200);
    const { id } = (await createRes.json()) as { id: string };

    const sseRes = await fetch(`${baseUrl}/api/events?run=${encodeURIComponent(id)}`);
    assert.equal(sseRes.status, 200);
    const events = parseSseEvents(await sseRes.text());
    const names = events.map((e) => e.event);
    assert.ok(names.includes("start"));
    assert.ok(names.includes("tool_call"));
    assert.ok(names.includes("tool_result"));
    assert.ok(names.includes("done"));

    const doneEvent = events.find((e) => e.event === "done")!.data as ReviewResult & { markdown: string };
    assert.equal(doneEvent.report.verdict, "request_changes");
    assert.match(doneEvent.markdown, /## PR Review: Request Changes/);

    // Replaying the consumed run ID must return 404.
    const replay = await fetch(`${baseUrl}/api/events?run=${encodeURIComponent(id)}`);
    assert.equal(replay.status, 404);
  } finally {
    await app.close();
  }

  // 2. Client disconnect aborts upstream runner via AbortSignal
  let abortedPromiseResolve!: () => void;
  const abortedPromise = new Promise<void>((resolve) => {
    abortedPromiseResolve = resolve;
  });

  const hangingRunner = async (opts: ReviewOptions): Promise<ReviewResult> => {
    opts.on?.start?.({ model: "grok-4.7", effort: "low", cacheKey: "k", diff: parseUnifiedDiff(opts.diffText) });
    opts.on?.turn?.(1);
    return await new Promise<ReviewResult>((_resolve, reject) => {
      opts.signal?.addEventListener(
        "abort",
        () => {
          abortedPromiseResolve();
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        },
        { once: true },
      );
    });
  };

  const abortApp = await startServer({ reviewRunner: hangingRunner, hasApiKey: () => true });
  try {
    const createRes = await fetch(`${abortApp.baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diff: sample.diff, effort: "low", demo: false }),
    });
    const { id } = (await createRes.json()) as { id: string };

    const clientAbort = new AbortController();
    const ssePromise = fetch(`${abortApp.baseUrl}/api/events?run=${encodeURIComponent(id)}`, {
      signal: clientAbort.signal,
    }).then(async (res) => {
      const reader = res.body!.getReader();
      await reader.read(); // wait for first SSE chunk ("start")
      clientAbort.abort();
      await reader.cancel().catch(() => {});
    }).catch(() => {});

    await Promise.race([
      abortedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for server AbortSignal")), 2000)),
    ]);
    await ssePromise;

    const health = await fetch(`${abortApp.baseUrl}/api/health`);
    assert.equal(health.status, 200);
  } finally {
    await abortApp.app.close();
  }
});

test("SSE endpoint aborts signal and emits failure event when runner throws", async () => {
  const sample = (await getSampleDiff("cache-headers-cleanup"))!;
  let capturedSignal: AbortSignal | undefined;

  const failingRunner = async (opts: ReviewOptions): Promise<ReviewResult> => {
    capturedSignal = opts.signal;
    throw new Error("Simulated upstream 503");
  };

  const { app, baseUrl } = await startServer({ reviewRunner: failingRunner, hasApiKey: () => true });
  try {
    const createRes = await fetch(`${baseUrl}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ diff: sample.diff, demo: false }),
    });
    const { id } = (await createRes.json()) as { id: string };

    const sseRes = await fetch(`${baseUrl}/api/events?run=${encodeURIComponent(id)}`);
    assert.equal(sseRes.status, 200);
    const events = parseSseEvents(await sseRes.text());
    const failure = events.find((e) => e.event === "failure");
    assert.ok(failure);
    assert.deepEqual(failure.data, { message: "Simulated upstream 503" });
    assert.equal(capturedSignal?.aborted, true, "catch block must abort AbortController");
  } finally {
    await app.close();
  }
});
