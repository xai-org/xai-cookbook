import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseUnifiedDiff } from "../src/diff.ts";
import { createToolExecutor, resolveSafeRepoPath } from "../src/tools.ts";

const SAMPLE_DIFF = parseUnifiedDiff(`diff --git a/src/service.ts b/src/service.ts
--- a/src/service.ts
+++ b/src/service.ts
@@ -1,3 +1,4 @@
 export function compute(x: number): number {
+  if (x < 0) return 0;
   return x * 2;
 }
`);

async function withTempRepo(fn: (ctx: { repoRoot: string; outsideFile: string }) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "diff-to-pr-review-test-"));
  const repoRoot = join(base, "repo");
  const outsideFile = join(base, "secret-outside.txt");
  await mkdir(join(repoRoot, "src"), { recursive: true });
  await mkdir(join(repoRoot, ".git"), { recursive: true });

  await writeFile(outsideFile, "TOP SECRET OUTSIDE REPO\n", "utf8");
  await writeFile(
    join(repoRoot, "src/service.ts"),
    Array.from({ length: 25 }, (_, i) => `export const line${i + 1} = ${i + 1}; // token_${i + 1}`).join("\n") + "\n",
    "utf8",
  );
  await writeFile(join(repoRoot, "src/helper.ts"), "export function helper() { return 'NeedleValue'; }\n", "utf8");
  await writeFile(join(repoRoot, ".env"), "API_TOKEN=do-not-read\n", "utf8");
  await writeFile(join(repoRoot, ".ENV.local"), "LOCAL_SECRET=do-not-read-mixed-case\n", "utf8");
  await writeFile(join(repoRoot, ".env.example"), "XAI_API_KEY=\n", "utf8");
  await writeFile(join(repoRoot, ".git/config"), "[core]\n\trepositoryformatversion = 0\n", "utf8");
  await writeFile(join(repoRoot, "src/binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  await writeFile(join(repoRoot, "src/large.txt"), "x".repeat(4096), "utf8");
  await symlink(outsideFile, join(repoRoot, "src/escape-link.txt"));
  await symlink(join(repoRoot, "src/helper.ts"), join(repoRoot, "src/internal-link.ts"));

  try {
    await fn({ repoRoot, outsideFile });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("resolveSafeRepoPath rejects traversal, absolute escapes, symlink escapes, .git, and .env", async () => {
  await withTempRepo(async ({ repoRoot, outsideFile }) => {
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, "../secret-outside.txt"), /escapes the repository root/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, "src/../../secret-outside.txt"), /escapes the repository root/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, outsideFile), /escapes the repository root/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, "src/escape-link.txt"), /symbolic link/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, ".git/config"), /guardrails/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, ".GIT/config"), /guardrails/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, ".env"), /guardrails/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, ".ENV.local"), /guardrails/);
    await assert.rejects(() => resolveSafeRepoPath(repoRoot, "src/service.ts\0.txt"), /control characters/);

    // Legitimate repo files, internal symlinks, and .env.example remain readable.
    const ok = await resolveSafeRepoPath(repoRoot, "src/service.ts");
    assert.equal(ok.relativePath, "src/service.ts");

    const internalLink = await resolveSafeRepoPath(repoRoot, "src/internal-link.ts");
    assert.equal(internalLink.relativePath, "src/helper.ts");

    const envExample = await resolveSafeRepoPath(repoRoot, ".env.example");
    assert.equal(envExample.relativePath, ".env.example");
  });
});

test("read_file_lines enforces line ranges, maxReadLines, maxFileBytes, and binary checks", async () => {
  await withTempRepo(async ({ repoRoot }) => {
    const exec = createToolExecutor({
      diff: SAMPLE_DIFF,
      repoRoot,
      limits: { maxFileBytes: 2048, maxReadLines: 5 },
    });

    const slice = await exec.execute("read_file_lines", JSON.stringify({ path: "src/service.ts", start_line: 3, end_line: 20 }));
    assert.equal(slice.ok, true);
    assert.equal(slice.output.start_line, 3);
    assert.equal(slice.output.end_line, 7);
    assert.equal(slice.output.truncated, true);
    assert.match(String(slice.output.content), /3 \| export const line3 = 3;/);
    assert.match(String(slice.output.content), /7 \| export const line7 = 7;/);

    const tooBig = await exec.execute("read_file_lines", JSON.stringify({ path: "src/large.txt" }));
    assert.equal(tooBig.ok, false);
    assert.match(String(tooBig.output.error), /exceeding the 2048-byte read cap/);

    const binary = await exec.execute("read_file_lines", JSON.stringify({ path: "src/binary.bin" }));
    assert.equal(binary.ok, false);
    assert.match(String(binary.output.error), /binary/);

    const traversal = await exec.execute("read_file_lines", JSON.stringify({ path: "../secret-outside.txt" }));
    assert.equal(traversal.ok, false);
    assert.match(String(traversal.output.error), /escapes the repository root/);
  });
});

test("search_repo searches text safely, skips .env/.git/binary/escape symlinks, and enforces limits", async () => {
  await withTempRepo(async ({ repoRoot }) => {
    const exec = createToolExecutor({
      diff: SAMPLE_DIFF,
      repoRoot,
      limits: { maxSearchMatches: 3 },
    });

    // Case-insensitive search finds NeedleValue.
    const found = await exec.execute("search_repo", JSON.stringify({ query: "needlevalue", path_prefix: "src" }));
    assert.equal(found.ok, true);
    const matches = found.output.matches as Array<{ path: string; line: number; preview: string }>;
    assert.ok(matches.some((m) => m.path === "src/helper.ts" && m.line === 1));

    // Pipe-separated multi-term queries (common from Grok) match any literal term without regex/ReDoS.
    const multi = await exec.execute("search_repo", JSON.stringify({ query: "NeedleValue|token_5|nonexistent", path_prefix: "src" }));
    assert.equal(multi.ok, true);
    const multiMatches = multi.output.matches as Array<{ path: string; line: number }>;
    assert.ok(multiMatches.some((m) => m.path === "src/helper.ts" && m.line === 1));
    assert.ok(multiMatches.some((m) => m.path === "src/service.ts" && m.line === 5));

    // Must never leak .env, mixed-case .ENV.local, or outside symlink content.
    const envSearch = await exec.execute("search_repo", JSON.stringify({ query: "do-not-read" }));
    assert.equal(envSearch.ok, true);
    assert.equal((envSearch.output.matches as unknown[]).length, 0);

    const mixedEnvSearch = await exec.execute("search_repo", JSON.stringify({ query: "do-not-read-mixed-case" }));
    assert.equal(mixedEnvSearch.ok, true);
    assert.equal((mixedEnvSearch.output.matches as unknown[]).length, 0);

    const outsideSearch = await exec.execute("search_repo", JSON.stringify({ query: "TOP SECRET OUTSIDE" }));
    assert.equal(outsideSearch.ok, true);
    assert.equal((outsideSearch.output.matches as unknown[]).length, 0);

    // Traversal in path_prefix is rejected.
    const badPrefix = await exec.execute("search_repo", JSON.stringify({ query: "secret", path_prefix: ".." }));
    assert.equal(badPrefix.ok, false);

    // Match limit truncates cleanly.
    const capped = await exec.execute("search_repo", JSON.stringify({ query: "export const line", max_results: 10 }));
    assert.equal(capped.ok, true);
    assert.equal((capped.output.matches as unknown[]).length, 3);
    assert.equal(capped.output.truncated, true);
  });
});

test("list_changed_files, get_diff_hunk, bad JSON, and unknown tools behave cleanly", async () => {
  const exec = createToolExecutor({ diff: SAMPLE_DIFF, repoRoot: null });

  const listed = await exec.execute("list_changed_files", "{}");
  assert.equal(listed.ok, true);
  assert.equal((listed.output.files as Array<{ path: string }>)[0].path, "src/service.ts");

  const hunk = await exec.execute("get_diff_hunk", JSON.stringify({ path: "src/service.ts", hunk_index: 0 }));
  assert.equal(hunk.ok, true);
  assert.equal((hunk.output.hunks as unknown[]).length, 1);

  const badIndex = await exec.execute("get_diff_hunk", JSON.stringify({ path: "src/service.ts", hunk_index: 9 }));
  assert.equal(badIndex.ok, false);

  const diffOnlyRead = await exec.execute("read_file_lines", JSON.stringify({ path: "src/service.ts" }));
  assert.equal(diffOnlyRead.ok, false);
  assert.match(String(diffOnlyRead.output.error), /diff-only mode/);

  const badJson = await exec.execute("get_diff_hunk", "{not valid json");
  assert.equal(badJson.ok, false);
  assert.match(String(badJson.output.error), /Invalid JSON/);

  const unknown = await exec.execute("delete_repo", "{}");
  assert.equal(unknown.ok, false);
  assert.match(String(unknown.output.error), /Unknown tool/);
});
