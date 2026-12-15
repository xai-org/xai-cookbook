import assert from "node:assert/strict";
import test from "node:test";
import { buildDiffPromptBlock, formatHunkWithLineNumbers, parseUnifiedDiff } from "../src/diff.ts";

test("parseUnifiedDiff parses multi-file diffs with added, modified, deleted, renamed, and binary files", () => {
  const patch = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,3 +10,4 @@ export function greet(name: string) {
   const trimmed = name.trim();
-  return "hi " + trimmed;
+  if (!trimmed) return "hello";
+  return \`hello \${trimmed}\`;
 }
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const VERSION = 1;
+export const READY = true;
\\ No newline at end of file
diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1 +0,0 @@
-export const LEGACY = true;
diff --git a/src/before.ts b/src/after.ts
similarity index 90%
rename from src/before.ts
rename to src/after.ts
@@ -1 +1 @@
-export const name = "before";
+export const name = "after";
diff --git a/assets/logo.png b/assets/logo.png
index 5555555..6666666 100644
Binary files a/assets/logo.png and b/assets/logo.png differ
`;

  const parsed = parseUnifiedDiff(patch);
  assert.equal(parsed.files.length, 5);
  assert.equal(parsed.totalAdded, 5);
  assert.equal(parsed.totalRemoved, 3);

  const [modified, added, deleted, renamed, binary] = parsed.files;
  assert.equal(modified.path, "src/app.ts");
  assert.equal(modified.status, "modified");
  assert.equal(modified.added, 2);
  assert.equal(modified.removed, 1);
  assert.equal(modified.hunks.length, 1);
  assert.deepEqual(
    modified.hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine]),
    [
      ["context", 10, 10],
      ["remove", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["context", 12, 13],
    ],
  );

  assert.equal(added.path, "src/new.ts");
  assert.equal(added.status, "added");
  assert.equal(added.added, 2);
  assert.equal(added.removed, 0);

  assert.equal(deleted.path, "src/old.ts");
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.removed, 1);

  assert.equal(renamed.oldPath, "src/before.ts");
  assert.equal(renamed.path, "src/after.ts");
  assert.equal(renamed.status, "renamed");

  assert.equal(binary.path, "assets/logo.png");
  assert.equal(binary.binary, true);
  assert.equal(binary.hunks.length, 0);
});

test("parseUnifiedDiff supports headerless unified diffs and quoted paths with spaces", () => {
  const headerless = `--- a/src/math.ts\t2026-12-15
+++ b/src/math.ts\t2026-12-15
@@ -1,2 +1,2 @@
-export const add = (a: number, b: number) => a - b;
+export const add = (a: number, b: number) => a + b;
 export const zero = 0;
`;
  const parsed = parseUnifiedDiff(headerless);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].path, "src/math.ts");
  assert.equal(parsed.files[0].added, 1);
  assert.equal(parsed.files[0].removed, 1);

  const quoted = `diff --git "a/docs/my guide.md" "b/docs/my guide.md"
--- "a/docs/my guide.md"
+++ "b/docs/my guide.md"
@@ -1 +1 @@
-old
+new
`;
  const parsedQuoted = parseUnifiedDiff(quoted);
  assert.equal(parsedQuoted.files[0].path, "docs/my guide.md");
});

test("formatHunkWithLineNumbers and buildDiffPromptBlock render and truncate cleanly", () => {
  const diff = parseUnifiedDiff(`diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
-const a = 1;
+const a = 2;
 export { a };
`);

  const formatted = formatHunkWithLineNumbers(diff.files[0].hunks[0]);
  assert.match(formatted, /^@@ -1,2 \+1,2 @@/m);
  assert.match(formatted, /1 \|\s+\| - const a = 1;/);
  assert.match(formatted, /\|\s+1 \| \+ const a = 2;/);

  const truncated = buildDiffPromptBlock(diff, 80);
  assert.equal(truncated.truncated, true);
  assert.match(truncated.text, /Diff truncated in initial prompt/);
});

test("parseUnifiedDiff returns empty file list for non-diff text", () => {
  const parsed = parseUnifiedDiff("just plain prose without diff markers");
  assert.equal(parsed.files.length, 0);
  assert.equal(parsed.totalAdded, 0);
  assert.equal(parsed.totalRemoved, 0);
});
