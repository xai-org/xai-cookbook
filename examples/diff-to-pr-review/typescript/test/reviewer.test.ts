import assert from "node:assert/strict";
import test from "node:test";
import type { ClientToolCall, CreateParams, FunctionToolCall, InputItem, RequestOpts, Usage } from "@grok/sdk";
import { SAMPLE_REPO_DIR, getSampleDiff } from "../src/fixtures.ts";
import {
  type GrokClientLike,
  type ModelResponseLike,
  type ResponseStreamLike,
  type ReviewReport,
  type ReviewStreamListeners,
  parseReviewReport,
  reviewDiff,
} from "../src/reviewer.ts";

type ScriptedTurn = {
  reasoning?: string;
  toolCalls?: FunctionToolCall[];
  jsonPayload?: unknown;
  usage?: Partial<Usage>;
  delayMs?: number;
};

function makeUsage(partial: Partial<Usage> = {}): Usage {
  return {
    input_tokens: partial.input_tokens ?? 1000,
    output_tokens: partial.output_tokens ?? 200,
    total_tokens: partial.total_tokens ?? 1200,
    input_tokens_details: partial.input_tokens_details ?? { cached_tokens: 0 },
    output_tokens_details: partial.output_tokens_details ?? { reasoning_tokens: 80 },
    num_sources_used: 0,
    num_server_side_tools_used: 0,
    cost_usd: partial.cost_usd ?? 0.0025,
    cost_in_nano_usd: null,
    cost_in_usd_ticks: null,
  };
}

function createMockClient(turns: ScriptedTurn[]): {
  client: GrokClientLike;
  requests: Array<{ body: CreateParams & { stream: true }; opts?: RequestOpts }>;
} {
  const requests: Array<{ body: CreateParams & { stream: true }; opts?: RequestOpts }> = [];
  let index = 0;

  const client: GrokClientLike = {
    responses: {
      async create(body, opts) {
        requests.push({ body, opts });
        const script = turns[index++];
        if (!script) {
          throw new Error(`Unexpected extra turn #${index}`);
        }

        const listeners: {
          [K in keyof ReviewStreamListeners]?: Array<ReviewStreamListeners[K]>;
        } = {};

        const stream: ResponseStreamLike = {
          on(event, listener) {
            const list = (listeners[event] ?? []) as Array<typeof listener>;
            list.push(listener);
            (listeners as Record<string, unknown>)[event] = list;
            return stream;
          },
          async done(): Promise<ModelResponseLike> {
            if (script.delayMs) {
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, script.delayMs);
                opts?.signal?.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(timer);
                    const err = new Error("Aborted");
                    err.name = "AbortError";
                    reject(err);
                  },
                  { once: true },
                );
              });
            }

            if (script.reasoning) {
              for (const fn of listeners.reasoning ?? []) fn(script.reasoning);
            }
            for (const call of script.toolCalls ?? []) {
              for (const fn of listeners.client_tool_call ?? []) fn(call as ClientToolCall);
            }
            if (script.jsonPayload !== undefined) {
              for (const fn of listeners.json ?? []) fn(script.jsonPayload);
            }

            const usage = makeUsage(script.usage);
            const rawJsonText = script.jsonPayload !== undefined ? JSON.stringify(script.jsonPayload) : "";
            const toInputItems: InputItem[] = (script.toolCalls ?? []).map((call) => ({
              type: "function_call",
              call_id: call.call_id,
              name: call.name,
              arguments: call.arguments,
            }));

            return {
              id: `resp_mock_${index}`,
              output: [],
              usage,
              toText: () => rawJsonText,
              toInput: () => toInputItems,
              toJson: () => {
                if (script.jsonPayload === undefined) throw new Error("No JSON payload");
                return script.jsonPayload;
              },
            };
          },
        };

        return stream;
      },
    },
  };

  return { client, requests };
}

test("reviewDiff executes multi-turn tool calls, preserves prompt_cache_key, streams events, and ranks findings", async () => {
  const sample = (await getSampleDiff("auth-token-bypass"))!;

  // Deliberately return findings out of severity order to verify sorting.
  const unsortedReport: ReviewReport = {
    verdict: "request_changes",
    risk_level: "high",
    summary: "Security regressions found in session token verification and redirect handling.",
    triage_labels: ["Security", "auth", "security"],
    findings: [
      {
        file: "src/auth.ts",
        line: 39,
        severity: "low",
        category: "maintainability",
        title: "Extract redirect validation helper",
        explanation: "Centralizing redirect checks avoids drift across endpoints.",
        suggested_fix: "return isSafeRelativePath(nextUrl) ? nextUrl : '/dashboard';",
      },
      {
        file: "src/auth.ts",
        line: 16,
        severity: "critical",
        category: "security",
        title: "Fallback hardcoded signing key",
        explanation: "Missing SESSION_SECRET silently falls back to a static key.",
        suggested_fix: 'if (!config.sessionSecret) throw new Error("SESSION_SECRET required");',
      },
    ],
  };

  const { client, requests } = createMockClient([
    {
      reasoning: "Checking config.ts and auth.ts context.",
      toolCalls: [
        { type: "function_call", call_id: "call_1", name: "read_file_lines", arguments: JSON.stringify({ path: "src/config.ts", start_line: 1, end_line: 30 }) },
        { type: "function_call", call_id: "call_2", name: "read_file_lines", arguments: JSON.stringify({ path: "../../etc/passwd" }) },
      ],
      usage: { input_tokens: 1500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 120, cost_usd: 0.004 },
    },
    {
      reasoning: "Drafting final structured review report.",
      jsonPayload: unsortedReport,
      usage: { input_tokens: 1900, input_tokens_details: { cached_tokens: 1400 }, output_tokens: 340, cost_usd: 0.003 },
    },
  ]);

  const seenEvents: string[] = [];
  const toolResults: Array<{ name: string; ok: boolean }> = [];

  const result = await reviewDiff({
    diffText: sample.diff,
    repoRoot: SAMPLE_REPO_DIR,
    effort: "high",
    cacheKey: "test-cache-key-1",
    client,
    on: {
      start: () => seenEvents.push("start"),
      turn: (t) => seenEvents.push(`turn:${t}`),
      reasoning: () => seenEvents.push("reasoning"),
      toolCall: (c) => seenEvents.push(`call:${c.name}`),
      toolResult: (r) => {
        seenEvents.push(`res:${r.name}:${r.ok}`);
        toolResults.push({ name: r.name, ok: r.ok });
      },
      draft: () => seenEvents.push("draft"),
      usage: (u) => seenEvents.push(`usage:${u.turn}`),
    },
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.model, "grok-4.7");
  assert.equal(requests[0].body.prompt_cache_key, "test-cache-key-1");
  assert.equal(requests[1].body.prompt_cache_key, "test-cache-key-1");
  assert.deepEqual(requests[0].body.reasoning, { effort: "high" });
  assert.equal(requests[0].body.text?.format?.type, "json_schema");

  // Second request must carry both function_call_output items (one succeeded, one blocked traversal).
  const secondInput = requests[1].body.input as Array<Record<string, unknown>>;
  const outputs = secondInput.filter((item) => item.type === "function_call_output");
  assert.equal(outputs.length, 2);
  assert.match(String(outputs[0].output), /loadConfig/);
  assert.match(String(outputs[1].output), /escapes the repository root/);

  assert.deepEqual(toolResults, [
    { name: "read_file_lines", ok: true },
    { name: "read_file_lines", ok: false },
  ]);

  // Findings sorted critical first, labels deduplicated & lowercased.
  assert.equal(result.report.verdict, "request_changes");
  assert.deepEqual(result.report.triage_labels, ["security", "auth"]);
  assert.deepEqual(
    result.report.findings.map((f) => f.severity),
    ["critical", "low"],
  );
  assert.equal(result.totals.turns, 2);
  assert.equal(result.totals.toolCalls, 2);
  assert.equal(result.totals.inputTokens, 3400);
  assert.equal(result.totals.cachedTokens, 1400);
  assert.ok(Math.abs(result.totals.costUsd - 0.007) < 1e-9);
  assert.ok(seenEvents.includes("draft"));
});

test("reviewDiff stops at maxTurns when model never finishes calling tools", async () => {
  const sample = (await getSampleDiff("cache-headers-cleanup"))!;
  const loopingCall: FunctionToolCall = {
    type: "function_call",
    call_id: "loop_1",
    name: "list_changed_files",
    arguments: "{}",
  };
  const { client } = createMockClient([
    { toolCalls: [loopingCall] },
    { toolCalls: [{ ...loopingCall, call_id: "loop_2" }] },
  ]);

  await assert.rejects(
    () => reviewDiff({ diffText: sample.diff, maxTurns: 2, client }),
    /did not finish within 2 turns/,
  );
});

test("reviewDiff respects AbortSignal cancellation", async () => {
  const sample = (await getSampleDiff("cache-headers-cleanup"))!;
  const { client } = createMockClient([
    { delayMs: 2000, jsonPayload: { verdict: "approve", risk_level: "low", summary: "ok", triage_labels: [], findings: [] } },
  ]);

  const abort = new AbortController();
  setTimeout(() => abort.abort(), 30);

  await assert.rejects(
    () => reviewDiff({ diffText: sample.diff, client, signal: abort.signal }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
});

test("reviewDiff emits no unhandledRejection when aborting after a client_tool_call arrives", async () => {
  const sample = (await getSampleDiff("cache-headers-cleanup"))!;
  const abort = new AbortController();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const client: GrokClientLike = {
    responses: {
      async create(_body, opts) {
        let onToolCall: ((call: ClientToolCall) => void) | undefined;
        const stream: ResponseStreamLike = {
          on(event, listener) {
            if (event === "client_tool_call") {
              onToolCall = listener as (call: ClientToolCall) => void;
            }
            return stream;
          },
          async done(): Promise<ModelResponseLike> {
            // Emit a tool call mid-stream, then abort before stream.done() completes.
            onToolCall?.({
              type: "function_call",
              call_id: "call_abort_1",
              name: "list_changed_files",
              arguments: "{}",
            });
            abort.abort();
            if (opts?.signal?.aborted) {
              const err = new Error("Stream aborted");
              err.name = "AbortError";
              throw err;
            }
            throw new Error("Expected abort");
          },
        };
        return stream;
      },
    },
  };

  try {
    await assert.rejects(
      () => reviewDiff({ diffText: sample.diff, client, signal: abort.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    // Allow any dangling promise rejections to surface on the event loop.
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(unhandled, [], "No unhandledRejection should fire on mid-turn abort");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("parseReviewReport rejects malformed reports and invalid enums", () => {
  assert.throws(() => parseReviewReport(null), /JSON object/);
  assert.throws(
    () => parseReviewReport({ verdict: "merge_now", risk_level: "low", summary: "x", triage_labels: [], findings: [] }),
    /Invalid verdict/,
  );
  assert.throws(
    () => parseReviewReport({ verdict: "approve", risk_level: "extreme", summary: "x", triage_labels: [], findings: [] }),
    /Invalid risk_level/,
  );
  assert.throws(
    () => parseReviewReport({
      verdict: "comment",
      risk_level: "low",
      summary: "ok",
      triage_labels: [],
      findings: [{ file: "a.ts", line: -1, severity: "low", category: "bug", title: "t", explanation: "e", suggested_fix: "" }],
    }),
    /invalid line number/,
  );
});
