import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseUnifiedDiff } from "./diff.ts";
import { DEFAULT_EFFORT, DEFAULT_MODEL, type ReasoningEffort, type ReviewEvents, type ReviewReport, type ReviewResult, parseReviewReport } from "./reviewer.ts";
import { createToolExecutor } from "./tools.ts";

export const FIXTURES_DIR = fileURLToPath(new URL("../fixtures", import.meta.url));
export const SAMPLE_REPO_DIR = fileURLToPath(new URL("../fixtures/sample-repo", import.meta.url));

type SampleSpec = { id: string; title: string; description: string; file: string; expectedVerdict: ReviewReport["verdict"]; demoReport: ReviewReport };
export type SampleDiffMeta = Omit<SampleSpec, "demoReport">;
export type SampleDiff = SampleDiffMeta & { diff: string };

const SPECS = JSON.parse(readFileSync(new URL("../fixtures/samples.json", import.meta.url), "utf8")) as SampleSpec[];
export const SAMPLE_METADATA: readonly SampleDiffMeta[] = SPECS.map(({ demoReport: _d, ...meta }) => meta);

export const loadSampleDiffs = (): Promise<SampleDiff[]> =>
  Promise.all(SAMPLE_METADATA.map(async (m) => ({ ...m, diff: await readFile(new URL(`../fixtures/${m.file}`, import.meta.url), "utf8") })));

export async function getSampleDiff(id: string): Promise<SampleDiff | undefined> {
  const meta = SAMPLE_METADATA.find((s) => s.id === id);
  return meta ? { ...meta, diff: await readFile(new URL(`../fixtures/${meta.file}`, import.meta.url), "utf8") } : undefined;
}

export async function runDemoReview(options: { diffText: string; sampleId?: string; repoRoot?: string | null; effort?: ReasoningEffort; on?: ReviewEvents; signal?: AbortSignal }): Promise<ReviewResult> {
  const parsed = parseUnifiedDiff(options.diffText.trim());
  if (!parsed.files.length) throw new Error("No valid unified diff entries were found in the input.");

  const effort = options.effort ?? DEFAULT_EFFORT;
  const on = options.on ?? {};
  const executor = createToolExecutor({ diff: parsed, repoRoot: options.repoRoot });
  on.start?.({ model: DEFAULT_MODEL, effort, cacheKey: "demo-fixture-run", diff: parsed });
  on.turn?.(1);
  on.reasoning?.("Offline demo mode: inspecting diff and repo context with local read-only tools.\n");

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [{ name: "list_changed_files", args: {} }];
  const first = parsed.files.find((f) => !f.binary);
  if (first) {
    calls.push({ name: "get_diff_hunk", args: { path: first.path, hunk_index: 0 } });
    if (options.repoRoot) calls.push({ name: "read_file_lines", args: { path: first.path, start_line: 1, end_line: 60 } });
  }
  for (const [i, call] of calls.entries()) {
    if (options.signal?.aborted) { const e = new Error("Review aborted."); e.name = "AbortError"; throw e; }
    const id = `demo-call-${i + 1}`;
    on.toolCall?.({ id, ...call });
    const res = await executor.execute(call.name, JSON.stringify(call.args));
    on.toolResult?.({ id, name: call.name, ok: res.ok, summary: res.summary });
  }

  on.turn?.(2);
  const paths = parsed.files.map((f) => f.path);
  const spec = SPECS.find((s) => s.id === options.sampleId) ?? SPECS.find((s) => s.demoReport.findings.some((f) => paths.includes(f.file)));
  const report = parseReviewReport(
    spec?.demoReport ?? {
      verdict: "comment", risk_level: "low", triage_labels: ["demo-mode"], findings: [],
      summary: `Offline demo parsed ${paths.length} file(s) (+${parsed.totalAdded}/-${parsed.totalRemoved}). Set XAI_API_KEY for live Grok 4.7 review.`,
    },
  );
  const totals = { turns: 2, toolCalls: calls.length, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 };
  on.draft?.(report);
  on.usage?.({ turn: 2, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0 }, totals);
  return { report, diff: parsed, model: DEFAULT_MODEL, effort, cacheKey: "demo-fixture-run", demo: true, totals };
}
