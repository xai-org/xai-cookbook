import assert from "node:assert/strict";
import { test } from "node:test";
import { PARTS, checkPlan, checkVerdict, standard } from "../../src/schemas.ts";
import { PLAN, verdict } from "../mock-grok.ts";

test("a valid shot plan passes unchanged", () => {
  assert.deepEqual(checkPlan(PLAN), PLAN);
});

test("shot plan numbers are clamped to what the app supports", () => {
  const plan = checkPlan({ ...PLAN, seconds: 30, key_poses: [{ at: 99, pose: "x" }] });
  assert.equal(plan.seconds, 8);
  assert.equal(plan.key_poses[0].at, 8);
  assert.equal(checkPlan({ ...PLAN, seconds: 1 }).seconds, 5);
});

test("shot plan text is trimmed and capped", () => {
  const plan = checkPlan({ ...PLAN, name: `  ${"n".repeat(100)}  `, prompt: "p".repeat(5000) });
  assert.equal(plan.name.length, 48);
  assert.equal(plan.prompt.length, 2000);
});

test("malformed shot plans are rejected", () => {
  for (const bad of [null, [], "plan", { ...PLAN, prompt: 4 }, { ...PLAN, prompt: "short" }, { ...PLAN, view: "top" }, { ...PLAN, loop: "yes" }, { ...PLAN, seconds: "6" }, { ...PLAN, seconds: Number.NaN }, { ...PLAN, key_poses: {} }, { ...PLAN, key_poses: [3] }]) {
    assert.throws(() => checkPlan(bad), Error, JSON.stringify(bad));
  }
});

test("a valid verdict passes, with every body part in order", () => {
  const v = checkVerdict(verdict(82));
  assert.equal(v.score, 82);
  assert.deepEqual(v.parts.map((p) => p.part), [...PARTS]);
});

test("verdict scores are clamped and unknown problems rejected", () => {
  const raw = verdict(250, [{ kind: "jitter", part: "torso", moments: [1, 99, 2.5, -1], detail: "shaky" }]);
  raw.parts[0].score = 40;
  const v = checkVerdict(raw);
  assert.equal(v.score, 100);
  assert.equal(v.parts[0].score, 10);
  assert.deepEqual(v.problems[0].moments, [1]);
  assert.throws(() => checkVerdict(verdict(50, [{ kind: "explode", part: "torso", moments: [], detail: "" }])));
  assert.throws(() => checkVerdict({ ...verdict(50), parts: verdict(50).parts.slice(1) }), /no score for head/);
});

test("standard() reports a failed check as issues instead of throwing", () => {
  const schema = standard(checkPlan);
  assert.deepEqual(schema["~standard"].validate(PLAN), { value: PLAN });
  const result = schema["~standard"].validate({});
  assert.ok("issues" in result && result.issues[0].message.length > 0);
});
