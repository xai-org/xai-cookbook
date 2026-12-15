import { lstatSync, realpathSync } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Tool } from "@grok/sdk";
import { type ParsedDiff, formatHunkWithLineNumbers } from "./diff.ts";

export const MAX_FILE_BYTES = 256_000;
export const MAX_READ_LINES = 200;
export const MAX_TOOL_OUTPUT_BYTES = 16_000;
export const MAX_SEARCH_MATCHES = 50;
export const MAX_SEARCH_FILES = 500;
const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", "build", "output", ".next", "coverage"]);

export const REVIEW_TOOLS: Tool[] = [
  { type: "function", name: "list_changed_files", description: "List changed files in the diff with status, line counts, and hunk counts.", parameters: { type: "object", properties: {}, required: [], additionalProperties: false } },
  {
    type: "function",
    name: "get_diff_hunk",
    description: "Return line-numbered diff hunks for a changed file. Omit hunk_index to return all hunks.",
    parameters: { type: "object", properties: { path: { type: "string" }, hunk_index: { type: "integer", minimum: 0 } }, required: ["path"], additionalProperties: false },
  },
  {
    type: "function",
    name: "read_file_lines",
    description: "Read up to 200 lines from a file inside the repository root.",
    parameters: { type: "object", properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } }, required: ["path"], additionalProperties: false },
  },
  {
    type: "function",
    name: "search_repo",
    description: "Search repository text files for a literal term or '|'-separated literal terms (e.g. 'verifyToken|loadConfig').",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        path_prefix: { type: "string" },
        case_sensitive: { type: "boolean" },
        max_results: { type: "integer", minimum: 1, maximum: MAX_SEARCH_MATCHES },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

export type ToolLimits = { maxFileBytes?: number; maxReadLines?: number; maxOutputBytes?: number; maxSearchMatches?: number; maxSearchFiles?: number };
export type ToolExecutionResult = { ok: boolean; output: Record<string, unknown>; summary: string };
export type ToolExecutor = { execute(name: string, rawArgs: string): Promise<ToolExecutionResult> };

// Resolves a path strictly inside repoRoot via realpath, blocking traversal, symlink escapes, .git, and .env* files.
export async function resolveSafeRepoPath(
  repoRoot: string,
  requestedPath: string,
  options: { allowDirectory?: boolean } = {},
): Promise<{ absolutePath: string; relativePath: string }> {
  const trimmed = typeof requestedPath === "string" ? requestedPath.trim() : "";
  if (!trimmed) throw new Error("Path must be a non-empty string.");
  if (/[\0\r\n]/.test(requestedPath)) throw new Error("Path contains forbidden control characters.");

  const realRoot = await realpath(repoRoot);
  const candidate = resolve(realRoot, trimmed);
  if (!isWithin(realRoot, candidate)) throw new Error(`Path "${requestedPath}" escapes the repository root.`);
  if (isForbidden(relative(realRoot, candidate))) throw new Error(`Access to "${requestedPath}" is blocked by repository read guardrails.`);

  if (!(await lstat(candidate).catch(() => null))) throw new Error(`File not found: ${requestedPath}`);
  const realTarget = await realpath(candidate).catch(() => null);
  if (!realTarget || !isWithin(realRoot, realTarget)) throw new Error(`Path "${requestedPath}" escapes the repository root via symbolic link.`);

  const rel = relative(realRoot, realTarget);
  if (isForbidden(rel)) throw new Error(`Access to "${requestedPath}" is blocked by repository read guardrails.`);
  if (!options.allowDirectory && !(await stat(realTarget)).isFile()) throw new Error(`Path "${requestedPath}" is not a regular file.`);
  return { absolutePath: realTarget, relativePath: rel.split(sep).join("/") };
}

export function assertRepoRoot(repoRoot: string): string {
  const realRoot = realpathSync(repoRoot);
  if (!lstatSync(realRoot).isDirectory()) throw new Error(`Repository root is not a directory: ${repoRoot}`);
  return realRoot;
}

export function createToolExecutor(options: { diff: ParsedDiff; repoRoot?: string | null; limits?: ToolLimits }): ToolExecutor {
  const limits: Required<ToolLimits> = {
    maxFileBytes: options.limits?.maxFileBytes ?? MAX_FILE_BYTES,
    maxReadLines: options.limits?.maxReadLines ?? MAX_READ_LINES,
    maxOutputBytes: options.limits?.maxOutputBytes ?? MAX_TOOL_OUTPUT_BYTES,
    maxSearchMatches: options.limits?.maxSearchMatches ?? MAX_SEARCH_MATCHES,
    maxSearchFiles: options.limits?.maxSearchFiles ?? MAX_SEARCH_FILES,
  };
  const repoRoot = options.repoRoot ? resolve(options.repoRoot) : null;

  return {
    async execute(name, rawArgs) {
      let args: Record<string, unknown>;
      try {
        const parsed: unknown = rawArgs?.trim() ? JSON.parse(rawArgs) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail(`Invalid JSON arguments for ${name}.`);
        args = parsed as Record<string, unknown>;
      } catch (err) {
        return fail(`Invalid JSON arguments for ${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        if (name === "list_changed_files") {
          const files = options.diff.files.map((f) => ({ path: f.path, old_path: f.oldPath, status: f.status, added: f.added, removed: f.removed, hunks: f.hunks.length, binary: f.binary }));
          return { ok: true, output: { files, total_added: options.diff.totalAdded, total_removed: options.diff.totalRemoved }, summary: `${files.length} changed file(s)` };
        }
        if (name === "get_diff_hunk") return getDiffHunk(options.diff, args, limits.maxOutputBytes);
        if (name === "read_file_lines") return await readFileLines(repoRoot, args, limits);
        if (name === "search_repo") return await searchRepo(repoRoot, args, limits);
        return fail(`Unknown tool "${name}".`);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  };
}

function getDiffHunk(diff: ParsedDiff, args: Record<string, unknown>, maxBytes: number): ToolExecutionResult {
  if (typeof args.path !== "string" || !args.path.trim()) return fail("get_diff_hunk requires a non-empty path.");
  const lookup = args.path.trim().replace(/^\.\//, "").replace(/^[ab]\//, "");
  const file = diff.files.find((f) => f.path === lookup || f.oldPath === lookup);
  if (!file) return fail(`File "${args.path}" is not present in the diff.`);
  if (file.binary) return { ok: true, output: { path: file.path, status: file.status, binary: true, hunks: [] }, summary: `${file.path} (binary)` };

  let selected = file.hunks;
  if (args.hunk_index !== undefined) {
    const idx = Number(args.hunk_index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= file.hunks.length) return fail(`Invalid hunk_index ${String(args.hunk_index)}.`);
    selected = [file.hunks[idx]];
  }
  const hunks: Array<{ index: number; header: string; content: string }> = [];
  let bytes = 0, truncated = false;
  for (const h of selected) {
    const content = formatHunkWithLineNumbers(h);
    const size = Buffer.byteLength(content, "utf8");
    if (bytes + size > maxBytes) {
      if (maxBytes - bytes > 128) hunks.push({ index: h.index, header: h.header, content: `${Buffer.from(content).subarray(0, maxBytes - bytes).toString("utf8")}\n[Truncated]` });
      truncated = true;
      break;
    }
    hunks.push({ index: h.index, header: h.header, content });
    bytes += size;
  }
  return { ok: true, output: { path: file.path, status: file.status, total_hunks: file.hunks.length, truncated, hunks }, summary: `${file.path} (${hunks.length}/${file.hunks.length} hunks)` };
}

async function readFileLines(repoRoot: string | null, args: Record<string, unknown>, limits: Required<ToolLimits>): Promise<ToolExecutionResult> {
  if (!repoRoot) return fail("Repository files are unavailable in diff-only mode.");
  if (typeof args.path !== "string" || !args.path.trim()) return fail("read_file_lines requires a non-empty path.");

  const { absolutePath, relativePath } = await resolveSafeRepoPath(repoRoot, args.path);
  const info = await stat(absolutePath);
  if (info.size > limits.maxFileBytes) return fail(`File "${relativePath}" is ${info.size} bytes, exceeding the ${limits.maxFileBytes}-byte read cap.`);
  const raw = await readFile(absolutePath);
  if (raw.subarray(0, 8192).includes(0)) return fail(`File "${relativePath}" appears to be binary.`);

  const lines = raw.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const start = args.start_line === undefined ? 1 : Number(args.start_line);
  const reqEnd = args.end_line === undefined ? start + 79 : Number(args.end_line);
  if (!Number.isInteger(start) || start < 1 || !Number.isInteger(reqEnd) || reqEnd < start) return fail("Invalid line range.");

  const end = Math.min(lines.length, reqEnd, start + limits.maxReadLines - 1);
  let truncated = reqEnd > start + limits.maxReadLines - 1 && end < lines.length;
  const out: string[] = [];
  let bytes = 0, last = start - 1;
  for (let n = start; n <= end; n++) {
    const row = `${String(n).padStart(5)} | ${lines[n - 1]}`;
    if ((bytes += Buffer.byteLength(row) + 1) > limits.maxOutputBytes) { truncated = true; break; }
    out.push(row);
    last = n;
  }
  const actualEnd = Math.max(start, last);
  return { ok: true, output: { path: relativePath, start_line: start, end_line: actualEnd, total_lines: lines.length, truncated, content: out.join("\n") }, summary: `${relativePath}:${start}-${actualEnd}` };
}

async function searchRepo(repoRoot: string | null, args: Record<string, unknown>, limits: Required<ToolLimits>): Promise<ToolExecutionResult> {
  if (!repoRoot) return fail("Repository search is unavailable in diff-only mode.");
  if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 200) return fail("search_repo requires a query of 1..200 characters.");

  const realRoot = await realpath(repoRoot);
  const searchRoot = args.path_prefix ? (await resolveSafeRepoPath(realRoot, String(args.path_prefix), { allowDirectory: true })).absolutePath : realRoot;
  const caseSensitive = args.case_sensitive === true;
  const reqLimit = Number(args.max_results ?? 25);
  const maxMatches = Number.isInteger(reqLimit) && reqLimit > 0 ? Math.min(reqLimit, limits.maxSearchMatches) : 25;
  // Split single-pipe queries ("foo|bar") into literal terms without regex/ReDoS; keep "||" intact as a literal code search.
  const rawTerms = args.query.includes("||") ? [args.query] : args.query.split("|").map((s) => s.trim()).filter(Boolean);
  const terms = (rawTerms.length ? rawTerms : [args.query]).slice(0, 12).map((t) => (caseSensitive ? t : t.toLowerCase()));

  const matches: Array<{ path: string; line: number; preview: string }> = [];
  let filesScanned = 0, bytes = 0, truncated = false;

  const scanFile = async (filePath: string) => {
    if (truncated || filesScanned >= limits.maxSearchFiles) { truncated ||= filesScanned >= limits.maxSearchFiles; return; }
    const rel = relative(realRoot, filePath);
    if (isForbidden(rel)) return;
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile() || info.size > limits.maxFileBytes) return;
    const raw = await readFile(filePath).catch(() => null);
    if (!raw || raw.subarray(0, 8192).includes(0)) return;

    filesScanned++;
    const relPosix = rel.split(sep).join("/");
    for (const [idx, line] of raw.toString("utf8").replace(/\r\n/g, "\n").split("\n").entries()) {
      const hay = caseSensitive ? line : line.toLowerCase();
      if (!terms.some((t) => hay.includes(t))) continue;
      const entry = { path: relPosix, line: idx + 1, preview: line.length > 240 ? `${line.slice(0, 237)}...` : line };
      if (matches.length >= maxMatches || (bytes += Buffer.byteLength(JSON.stringify(entry))) > limits.maxOutputBytes) { truncated = true; return; }
      matches.push(entry);
    }
  };

  if ((await stat(searchRoot)).isFile()) {
    await scanFile(searchRoot);
  } else {
    const queue = [searchRoot];
    while (queue.length && !truncated) {
      const dir = queue.shift()!;
      for (const entry of (await readdir(dir, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
        if (truncated) break;
        if (SKIPPED_DIRS.has(entry.name.toLowerCase()) || isSensitiveEnv(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          const target = await realpath(full).catch(() => null);
          if (target && isWithin(realRoot, target) && (await stat(target).catch(() => null))?.isFile()) await scanFile(target);
        } else if (entry.isDirectory()) queue.push(full);
        else if (entry.isFile()) await scanFile(full);
      }
    }
  }
  return { ok: true, output: { query: args.query, matches, files_scanned: filesScanned, truncated }, summary: `"${args.query}" -> ${matches.length} match(es)` };
}

const isSensitiveEnv = (name: string) => {
  const lower = name.toLowerCase();
  return lower !== ".env.example" && lower !== ".env.sample" && lower !== ".env.template" && (lower === ".env" || lower.startsWith(".env."));
};
const isForbidden = (rel: string) => {
  const parts = rel.split(sep).filter(Boolean).map((p) => p.toLowerCase());
  return parts.includes(".git") || parts.some(isSensitiveEnv);
};
const isWithin = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};
const fail = (error: string): ToolExecutionResult => ({ ok: false, output: { error }, summary: `error: ${error}` });
