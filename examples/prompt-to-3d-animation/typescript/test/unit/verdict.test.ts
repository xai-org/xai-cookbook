import assert from "node:assert/strict";
import { test } from "node:test";
import { JUDGE_PROMPT, PLAN_PROMPT, isFramingError, middleVerdict, passes, retryPlan } from "../../src/animation.ts";
import { checkVerdict } from "../../src/schemas.ts";
import { PLAN, verdict as mockVerdict } from "../mock-grok.ts";

// The mock's verdicts, read through the same schema check as the API's.
const verdict = (...args: Parameters<typeof mockVerdict>) => checkVerdict(mockVerdict(...args));

test("middleVerdict takes the middle look, and passing is a majority vote", () => {
  const swapped = verdict(90, [{ kind: "swapped_limbs", part: "left_arm", moments: [1], detail: "Arms swapped." }]);
  assert.equal(passes(swapped), false);
  assert.equal(middleVerdict([verdict(18), verdict(84), verdict(70)]).score, 70, "one stray low look doesn't count");
  assert.equal(middleVerdict([verdict(52), verdict(48), verdict(80)]).score, 52, "nor does one stray high one");
  // A high score that found swapped limbs fails, so it ranks below any look that passes.
  assert.equal(middleVerdict([swapped, verdict(74), verdict(82)]).score, 74);
  assert.equal(passes(middleVerdict([swapped, swapped, verdict(82)])), false);
  // With one look lost to an error, the better of the two that are left.
  assert.equal(middleVerdict([verdict(52), verdict(74)]).score, 74);
  assert.equal(middleVerdict([verdict(52)]).score, 52);
});

test("a take the capture refused for framing is retried with the framing rules repeated", () => {
  assert.equal(isFramingError(new Error("No full body found in 74% of frames. The whole body, head to feet, has to stay in view.")), true);
  assert.equal(isFramingError("No full body found in 100% of frames."), true);
  assert.equal(isFramingError(new Error("Pose tracking lost the full body in 41% of frames: part of the body left the picture, or the pose model couldn't follow it (as in a flip).")), true);
  assert.equal(isFramingError(new Error("Grok Imagine wouldn't make this video: no")), false);
  assert.equal(isFramingError(new Error("The video failed: No full body found in 3% of frames")), false, "only the capture's own message");
  const plan = { ...PLAN, view: "front" as const };
  const again = retryPlan(plan, null);
  assert.ok(again.prompt.startsWith(plan.prompt));
  assert.match(again.prompt, /even at the highest point of the move/);
  assert.match(again.prompt, /never follows the person/);
  // A judge's own prompt still wins when it wrote one.
  assert.equal(retryPlan(plan, verdict(40, [], "A new prompt.")).prompt, "A new prompt.");
});

// Measured live on 2026-12-19: on a correct front-view wave, the old judge prompt scored 52, 90 and 42 (once
// with "swapped limbs") because it named the person's left and right from the viewer's side. Comparing by
// where each limb is in the picture scored 82, 82 and 88, and still called a real (mirrored) swap 3 times
// out of 3. These pin the wording that fixed it.
test("the judge compares limbs by where they are in the picture, since nothing is mirrored", () => {
  assert.match(JUDGE_PROMPT, /rendered from the video's own camera and neither picture is mirrored/);
  assert.match(JUDGE_PROMPT, /Compare limbs by where they are in the picture/);
  assert.match(JUDGE_PROMPT, /Call limbs swapped only when the mannequin moves the limb on the other side of the picture/);
});

test("the shot plan leaves room for a jump and keeps the camera from following it", () => {
  assert.match(PLAN_PROMPT, /frame it for the highest point/);
  assert.match(PLAN_PROMPT, /never follows the person, even when they jump/);
  // A lite clip on 2026-12-19 drew a camera on a tripod into the room after the plan asked for "a camera
  // locked off on a tripod", so the plan asks for a static shot instead and says not to name either.
  assert.doesNotMatch(PLAN_PROMPT, /camera locked off on a tripod/);
  assert.match(PLAN_PROMPT, /Don't mention a tripod or a camera as things in the scene/);
});
