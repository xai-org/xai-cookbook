import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text as readStreamText } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify, styleText } from "node:util";
import { SAMPLE_METADATA, SAMPLE_REPO_DIR, getSampleDiff, runDemoReview } from "./fixtures.ts";
import { exceedsSeverityThreshold, formatJsonReport, formatMarkdownReport } from "./format.ts";
import { DEFAULT_EFFORT, DEFAULT_MAX_TURNS, DEFAULT_MODEL, type FindingSeverity, REASONING_EFFORTS, type ReasoningEffort, type ReviewEvents, SEVERITY_ORDER, reviewDiff } from "./reviewer.ts";
import { assertRepoRoot } from "./tools.ts";

const execFileAsync = promisify(execFile);
const SAFE_GIT_REF = /^[A-Za-z0-9._/@~^-]+$/;

export type CliOptions = {
  diffFile?: string; stdin: boolean; base?: string; sample?: string; repo?: string; noRepo: boolean;
  title?: string; context?: string; model: string; effort: ReasoningEffort; maxTurns: number;
  json: boolean; demo: boolean; quiet: boolean; marker?: string; out?: string; failOn: FindingSeverity | "none";
  listSamples: boolean; help: boolean;
};

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    stdin: false, noRepo: false, model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, maxTurns: DEFAULT_MAX_TURNS,
    json: false, demo: false, quiet: false, failOn: "none", listSamples: false, help: false,
  };
  const next = (i: number, flag: string, allowDash = false): string => {
    const val = argv[i + 1];
    if (val === undefined || (!allowDash && val.startsWith("-"))) throw new Error(`Flag ${flag} requires a value.`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--stdin") opts.stdin = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--demo") opts.demo = true;
    else if (arg === "--quiet" || arg === "-q") opts.quiet = true;
    else if (arg === "--no-repo") opts.noRepo = true;
    else if (arg === "--list-samples") opts.listSamples = true;
    else if (arg === "--base") opts.base = next(i++, arg);
    else if (arg === "--sample") opts.sample = next(i++, arg);
    else if (arg === "--repo") opts.repo = next(i++, arg);
    else if (arg === "--model") opts.model = next(i++, arg);
    else if (arg === "--out") opts.out = next(i++, arg);
    else if (arg === "--title") opts.title = next(i++, arg, true);
    else if (arg === "--context") opts.context = next(i++, arg, true);
    else if (arg === "--marker") opts.marker = next(i++, arg, true);
    else if (arg === "--effort") {
      const val = next(i++, arg);
      if (!REASONING_EFFORTS.includes(val as ReasoningEffort)) throw new Error(`Invalid --effort "${val}".`);
      opts.effort = val as ReasoningEffort;
    } else if (arg === "--max-turns") {
      const n = Number(next(i++, arg));
      if (!Number.isInteger(n) || n < 1) throw new Error("Invalid --max-turns.");
      opts.maxTurns = n;
    } else if (arg === "--fail-on") {
      const val = next(i++, arg);
      if (val !== "none" && !SEVERITY_ORDER.includes(val as FindingSeverity)) throw new Error(`Invalid --fail-on "${val}".`);
      opts.failOn = val as FindingSeverity | "none";
    } else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else if (!opts.diffFile) opts.diffFile = arg;
    else throw new Error(`Unexpected extra argument: ${arg}`);
  }
  return opts;
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || !SAFE_GIT_REF.test(trimmed)) throw new Error(`Invalid git ref "${ref}".`);
  return trimmed;
}

const USAGE = `Usage: npm run review -- [diff-file] [--base <ref> | --stdin | --sample <id>] [--repo <dir>] [--no-repo] [--title <text>] [--context <text>] [--model <id>] [--effort low|medium|high|xhigh] [--max-turns <n>] [--json] [--marker <text>] [--out <path>] [--fail-on <severity|none>] [--demo] [--quiet] [--list-samples]\n`;

async function main(): Promise<void> {
  let opts: CliOptions;
  try { opts = parseCliArgs(process.argv.slice(2)); }
  catch (err) { process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`); process.exitCode = 1; return; }
  if (opts.help) { process.stdout.write(USAGE); return; }
  if (opts.listSamples) { SAMPLE_METADATA.forEach((s) => process.stdout.write(`${s.id.padEnd(26)} ${s.title}\n`)); return; }

  const abort = new AbortController();
  const onSigint = () => { abort.abort(); process.stderr.write("\nAborted.\n"); };
  process.once("SIGINT", onSigint);
  try {
    const src = await resolveSource(opts);
    const on = opts.quiet ? {} : stderrLogger();
    const result = opts.demo
      ? await runDemoReview({ diffText: src.diffText, sampleId: src.sampleId, repoRoot: src.repoRoot, effort: opts.effort, on, signal: abort.signal })
      : await reviewDiff({ diffText: src.diffText, repoRoot: src.repoRoot, prTitle: opts.title ?? src.title, prContext: opts.context, model: opts.model, effort: opts.effort, maxTurns: opts.maxTurns, on, signal: abort.signal });
    const rendered = opts.json ? formatJsonReport(result) : formatMarkdownReport(result, { marker: opts.marker });
    if (opts.out) await writeFile(resolve(opts.out), rendered, "utf8");
    process.stdout.write(rendered);
    if (exceedsSeverityThreshold(result.report, opts.failOn)) process.exitCode = 2;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") { process.exitCode = 130; return; }
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function resolveSource(opts: CliOptions) {
  if (Number(Boolean(opts.diffFile)) + Number(Boolean(opts.base)) + Number(opts.stdin) + Number(Boolean(opts.sample)) > 1) {
    throw new Error("Specify only one diff source: <diff-file>, --base, --stdin, or --sample.");
  }
  const repoFor = (fallback: string) => (opts.noRepo ? null : assertRepoRoot(opts.repo ? resolve(opts.repo) : fallback));
  if (opts.sample) {
    const sample = await getSampleDiff(opts.sample);
    if (!sample) throw new Error(`Unknown sample "${opts.sample}".`);
    return { diffText: sample.diff, repoRoot: repoFor(SAMPLE_REPO_DIR), sampleId: sample.id, title: sample.title };
  }
  if (opts.base) {
    const cwd = assertRepoRoot(opts.repo ? resolve(opts.repo) : process.cwd());
    const { stdout } = await execFileAsync("git", ["diff", "--no-color", "--no-ext-diff", `${validateGitRef(opts.base)}...HEAD`], { cwd, maxBuffer: 10 * 1024 * 1024 });
    return { diffText: stdout, repoRoot: opts.noRepo ? null : cwd };
  }
  if (opts.diffFile) return { diffText: await readFile(resolve(opts.diffFile), "utf8"), repoRoot: repoFor(process.cwd()) };
  if (opts.stdin || (!process.stdin.isTTY && !opts.demo)) return { diffText: await readStreamText(process.stdin), repoRoot: repoFor(process.cwd()) };
  if (opts.demo) {
    const sample = (await getSampleDiff("auth-token-bypass"))!;
    return { diffText: sample.diff, repoRoot: repoFor(SAMPLE_REPO_DIR), sampleId: sample.id, title: sample.title };
  }
  throw new Error("No diff source provided. Pass a file, --base <ref>, --stdin, --sample <id>, or --demo.");
}

function stderrLogger(): ReviewEvents {
  let midLine = false;
  const log = (s: string) => { process.stderr.write(`${midLine ? "\n" : ""}${s}\n`); midLine = false; };
  return {
    start: ({ model, effort, diff }) => log(styleText("bold", `Reviewing ${diff.files.length} file(s) (+${diff.totalAdded}/-${diff.totalRemoved}) with ${model} (${effort})`)),
    turn: (t) => log(styleText("dim", `\n--- Turn ${t} ---`)),
    reasoning: (chunk) => { process.stderr.write(styleText("dim", chunk)); midLine = !chunk.endsWith("\n"); },
    toolCall: ({ name, args }) => log(styleText("cyan", `> ${name}(${JSON.stringify(args)})`)),
    toolResult: ({ name, ok, summary }) => log(styleText(ok ? "green" : "red", `  ${name}: ${summary}`)),
    usage: (u) => {
      if (!u.inputTokens && !u.outputTokens) return;
      const pct = u.inputTokens ? Math.round((u.cachedTokens / u.inputTokens) * 100) : 0;
      log(styleText("dim", `  ${u.inputTokens.toLocaleString()} in (${pct}% cached), ${u.outputTokens.toLocaleString()} out, $${u.costUsd.toFixed(4)}`));
    },
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
