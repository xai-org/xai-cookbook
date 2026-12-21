import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { outputDir, slugify } from "../../src/files.ts";
import { staticPath } from "../../src/static.ts";

test("slugify makes a safe folder name from any text", () => {
  assert.equal(slugify("A Backflip!"), "a-backflip");
  assert.equal(slugify("../../etc/passwd"), "etc-passwd");
  assert.equal(slugify("Café déjà vu"), "cafe-deja-vu");
  assert.equal(slugify("///"), "move");
  assert.equal(slugify("x".repeat(100)).length, 40);
});

test("output folders stay inside the output root", async () => {
  const root = await mkdtemp(join(tmpdir(), "p3a-"));
  try {
    for (const name of ["../escape", "..", "/abs/path", "a/../../b", "C:\\windows"]) {
      const dir = await outputDir(root, name);
      assert.ok(dir.startsWith(root + sep), `${name} -> ${dir}`);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("two runs of the same move get separate folders, even when they start at once", async () => {
  const root = await mkdtemp(join(tmpdir(), "p3a-"));
  try {
    const dirs = await Promise.all([outputDir(root, "Backflip"), outputDir(root, "backflip"), outputDir(root, "BACKFLIP!")]);
    assert.deepEqual(dirs.map((d) => d.slice(root.length + 1)).sort(), ["backflip", "backflip-2", "backflip-3"]);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the static server only maps whitelisted files", () => {
  assert.ok(staticPath("/")?.endsWith(`public${sep}index.html`));
  assert.ok(staticPath("/motion/retarget.js"));
  assert.ok(staticPath("/vendor/three/build/three.module.js"));
  assert.ok(staticPath("/vendor/three/examples/jsm/loaders/GLTFLoader.js"));
  assert.ok(staticPath("/vendor/mediapipe/wasm/vision_wasm_module_internal.wasm"));
  assert.ok(staticPath("/models/pose_landmarker_heavy.task"));
  for (const bad of [
    "/../package.json",
    "/%2e%2e/package.json",
    "/motion/..%2f..%2fsrc/server.ts",
    "/vendor/three/package.json",
    "/vendor/three/src/Three.js",
    "/vendor/mediapipe/../../package.json",
    "/models/other.task",
    "/tsconfig.json",
    "/motion/rig.js%00.html",
    "/motion\\rig.js",
    "/%E0%A4%A",
  ]) {
    assert.equal(staticPath(bad), undefined, bad);
  }
});
