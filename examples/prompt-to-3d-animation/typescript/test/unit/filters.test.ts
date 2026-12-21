import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore The motion code is plain JavaScript shared with the page.
import { OneEuroFilter, fillGaps, fitCurve, majorityFilter, medianFilter, oneEuro } from "../../public/motion/filters.js";

// A deterministic pseudo-random sequence, so the tests don't depend on Math.random.
function noise(seed: number) {
  let s = seed;
  return () => ((s = (s * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32 - 0.5) * 2;
}

test("One Euro removes most of the noise on a slow signal", () => {
  const rand = noise(1);
  const rate = 30;
  const truth = Array.from({ length: 300 }, (_, i) => Math.sin((i / rate) * 2 * Math.PI * 0.5));
  const noisy = truth.map((v) => v + rand() * 0.05);
  const smooth = oneEuro(noisy, rate, { minCutoff: 1.5, beta: 0.6 });
  const error = (series: ArrayLike<number>) => Math.sqrt(truth.reduce((sum, v, i) => sum + (series[i] - v) ** 2, 0) / truth.length);
  assert.ok(error(smooth) < error(noisy) * 0.7, `filtered ${error(smooth)} vs noisy ${error(noisy)}`);
});

test("One Euro follows a fast move closely because its cutoff rises with speed", () => {
  const f = new OneEuroFilter(30, { minCutoff: 1, beta: 5 });
  let out = 0;
  for (let i = 0; i < 10; i++) out = f.filter(i < 5 ? 0 : 1);
  assert.ok(out > 0.9, `after a step it reached ${out}`);
});

test("the forward-backward pass has no lag on a ramp", () => {
  const ramp = Array.from({ length: 60 }, (_, i) => i / 10);
  const out = oneEuro(ramp, 30, { minCutoff: 1, beta: 0 });
  assert.ok(Math.abs(out[30] - ramp[30]) < 0.05, `middle of the ramp is off by ${out[30] - ramp[30]}`);
});

test("short gaps are filled, exactly for a straight line", () => {
  const values = [0, 1, 2, 99, 99, 5, 6, 7];
  const valid = [true, true, true, false, false, true, true, true];
  const { values: out, valid: ok } = fillGaps(values, valid, 2);
  assert.deepEqual(Array.from(out as ArrayLike<number>, (v) => Math.round(v * 1e6) / 1e6), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.ok(ok.every(Boolean));
});

test("gaps longer than the limit stay missing, and edges hold the nearest value", () => {
  const { valid } = fillGaps([1, 0, 0, 0, 5], [true, false, false, false, true], 2);
  assert.deepEqual(valid, [true, false, false, false, true]);
  const edges = fillGaps([0, 0, 3, 4, 0], [false, false, true, true, false], 2);
  assert.deepEqual(Array.from(edges.values), [3, 3, 3, 4, 4]);
});

test("median and majority filters remove one-frame spikes", () => {
  assert.deepEqual(Array.from(medianFilter([1, 1, 9, 1, 1], 3)), [1, 1, 1, 1, 1]);
  assert.deepEqual(majorityFilter([true, true, false, true, true, false, false, true, false, false], 3), [true, true, true, true, true, false, false, false, false, false]);
});

test("a long gap in a moving signal is bridged with a straight line, never past its ends", () => {
  // Moving at 2 cm a frame into the gap and back out of it the other way: a cubic that follows those
  // slopes over 60 frames would swing about 18 cm past both ends.
  const n = 80;
  const values = Array.from({ length: n }, (_, i) => (i < 10 ? i * 0.02 : i >= 70 ? 0.18 - (i - 70) * 0.02 : 0));
  const valid = values.map((_, i) => i < 10 || i >= 70);
  const out = fillGaps(values, valid, n, { straight: true }).values as Float64Array;
  // Both ends of the gap sit at 18 cm, so the bridge is flat.
  for (let i = 10; i < 70; i++) assert.ok(Math.abs(out[i] - 0.18) < 1e-9, `frame ${i}: ${out[i]}`);
  const curved = fillGaps(values, valid, n).values as Float64Array;
  assert.ok(Math.max(...curved.slice(10, 70)) > 0.3, "(the cubic would have swung past)");
  // A short gap with no sample beyond one end is a straight line too, not a curve scaled by its length.
  const short = fillGaps([0, 99, 99, 3], [true, false, false, true], 2).values as Float64Array;
  assert.deepEqual(Array.from(short, (v) => Math.round(v * 1e9) / 1e9), [0, 1, 2, 3]);
});

test("fitCurve removes noise without cutting a fast move short, and leaves a parabola as it is", () => {
  const rand = noise(3);
  // A punch out and back, twice a second, sampled at 24 frames a second, in meters.
  const truth = Array.from({ length: 96 }, (_, i) => 0.3 * Math.sin((i / 24) * 2 * Math.PI * 2));
  const noisy = truth.map((v) => v + rand() * 0.02);
  const inner = (series: ArrayLike<number>) => truth.map((v, i) => [i, series[i] - v]).filter(([i]) => i > 8 && i < 88);
  const rms = (series: ArrayLike<number>) => Math.sqrt(inner(series).reduce((sum, [, e]) => sum + e * e, 0) / inner(series).length);
  const fitted = rms(fitCurve(noisy, 2.16));
  assert.ok(fitted < rms(oneEuro(noisy, 24, { minCutoff: 1.5, beta: 0.6 })) / 2, `${fitted} against One Euro's`);
  const curve = Array.from({ length: 40 }, (_, i) => 0.01 * i * i - 0.3 * i + 2);
  const same = fitCurve(curve, 2);
  for (let i = 6; i < 34; i++) assert.ok(Math.abs(same[i] - curve[i]) < 1e-9);
});
