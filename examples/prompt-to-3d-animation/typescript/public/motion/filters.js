// Signal cleanup for the landmark tracks: a curve-fitting smoother for the joints, the One Euro filter for
// slower signals, gap filling, and a running median.
// Each function works on one number per frame, so callers run them per coordinate.

/**
 * The One Euro filter (Casiez, Roussel, and Vogel, CHI 2012): a low-pass filter whose cutoff rises with
 * speed. Slow movement gets heavy smoothing, which removes jitter, and fast movement gets little, which
 * keeps it from lagging.
 */
export class OneEuroFilter {
  /**
   * @param {number} rate  Samples per second.
   * @param {{ minCutoff?: number, beta?: number, dCutoff?: number }} [params]
   *   minCutoff: cutoff in Hz when still. beta: how fast the cutoff rises with speed. dCutoff: cutoff
   *   for the speed estimate itself.
   */
  constructor(rate, { minCutoff = 1, beta = 0, dCutoff = 1 } = {}) {
    this.rate = rate;
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    /** @type {number | undefined} */
    this.x = undefined;
    this.dx = 0;
  }

  /** @param {number} cutoff */
  alpha(cutoff) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau * this.rate);
  }

  /** @param {number} value */
  filter(value) {
    if (this.x === undefined) {
      this.x = value;
      return value;
    }
    const dx = (value - this.x) * this.rate;
    this.dx += this.alpha(this.dCutoff) * (dx - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += this.alpha(cutoff) * (value - this.x);
    return this.x;
  }
}

/**
 * Runs the One Euro filter over a whole series forwards and then backwards and averages the two, so the
 * result doesn't lag behind the motion the way a single causal pass does.
 * @param {ArrayLike<number>} series
 * @param {number} rate
 * @param {{ minCutoff?: number, beta?: number, dCutoff?: number }} params
 * @returns {Float64Array}
 */
export function oneEuro(series, rate, params) {
  const n = series.length;
  const forward = new Float64Array(n);
  const backward = new Float64Array(n);
  const f = new OneEuroFilter(rate, params);
  for (let i = 0; i < n; i++) forward[i] = f.filter(series[i]);
  const b = new OneEuroFilter(rate, params);
  for (let i = n - 1; i >= 0; i--) backward[i] = b.filter(series[i]);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = (forward[i] + backward[i]) / 2;
  return out;
}

/**
 * Smooths a series by fitting a parabola to the samples around each one, nearer samples counting more, and
 * taking its middle (a Savitzky-Golay filter with Gaussian weights). A parabola follows the turn at the end
 * of a punch, which an average or a low-pass filter cuts short. On two fast Grok Imagine clips it halved the
 * forearms' error against the picture compared with One Euro (6.6 to 3.4 and 5.2 to 3.5 degrees), and left
 * less shake.
 * @param {ArrayLike<number>} series
 * @param {number} sigma  The spread of the weights, in samples.
 * @returns {Float64Array}
 */
export function fitCurve(series, sigma) {
  const n = series.length;
  const reach = Math.max(1, Math.ceil(sigma * 2.5));
  // Least squares for y = a + bk + ck² over k = -reach..reach. The weights are symmetric, so b drops out and
  // a comes down to one fixed kernel, from the weights' sums over k⁰, k², and k⁴.
  const weights = Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-(((i - reach) / sigma) ** 2) / 2));
  const moment = (/** @type {number} */ power) => weights.reduce((sum, w, i) => sum + w * (i - reach) ** power, 0);
  const [s0, s2, s4] = [moment(0), moment(2), moment(4)];
  const kernel = weights.map((w, i) => (w * (s4 - s2 * (i - reach) ** 2)) / (s0 * s4 - s2 * s2));
  // Past the ends the series is taken to hold its first or last value.
  return Float64Array.from({ length: n }, (_, i) => kernel.reduce((sum, w, k) => sum + w * series[Math.min(n - 1, Math.max(0, i + k - reach))], 0));
}

/**
 * Fills runs of missing samples no longer than `maxGap` by interpolating between the samples on either
 * side, with a cubic that matches their slopes, so a filled stretch joins the motion around it smoothly.
 * A run at the start or end is filled by holding the nearest sample. Longer runs stay missing.
 * With `straight`, runs are filled with a straight line instead: for long gaps, where a cubic that
 * follows the slopes at either end would swing far past both ends.
 * @param {ArrayLike<number>} values
 * @param {ArrayLike<boolean>} valid
 * @param {number} maxGap
 * @param {{ straight?: boolean }} [options]
 * @returns {{ values: Float64Array, valid: boolean[] }}
 */
export function fillGaps(values, valid, maxGap, options = {}) {
  const n = values.length;
  const out = Float64Array.from(values);
  const ok = Array.from(valid, Boolean);
  let i = 0;
  while (i < n) {
    if (ok[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !ok[j]) j++;
    const length = j - i;
    if (length <= maxGap) {
      const before = i - 1;
      const after = j;
      if (before >= 0 && after < n) {
        const p0 = out[before];
        const p1 = out[after];
        // Slopes from the samples just outside the gap, when there are any.
        const span = after - before;
        const straight = (p1 - p0) / span;
        const m0 = !options.straight && before - 1 >= 0 && ok[before - 1] ? out[before] - out[before - 1] : straight;
        const m1 = !options.straight && after + 1 < n && ok[after + 1] ? out[after + 1] - out[after] : straight;
        for (let k = i; k < j; k++) {
          const t = (k - before) / span;
          const t2 = t * t;
          const t3 = t2 * t;
          // Cubic Hermite in t from 0 to 1. The slopes are per sample, so they scale by the span.
          out[k] = (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 * span + (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1 * span;
          ok[k] = true;
        }
      } else if (before >= 0 || after < n) {
        const hold = before >= 0 ? out[before] : out[after];
        for (let k = i; k < j; k++) {
          out[k] = hold;
          ok[k] = true;
        }
      }
    }
    i = j;
  }
  return { values: out, valid: ok };
}

/**
 * A running median over `width` samples (odd), which removes single-frame spikes without blurring edges.
 * @param {ArrayLike<number>} series
 * @param {number} width
 * @returns {Float64Array}
 */
export function medianFilter(series, width) {
  const n = series.length;
  const half = Math.floor(width / 2);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const window = [];
    for (let k = Math.max(0, i - half); k <= Math.min(n - 1, i + half); k++) window.push(series[k]);
    window.sort((a, b) => a - b);
    out[i] = window[Math.floor(window.length / 2)];
  }
  return out;
}

/**
 * A running median for true/false flags: a flag holds only if most of the frames around it agree, which
 * removes one-frame flickers in contact detection.
 * @param {ArrayLike<boolean>} flags
 * @param {number} width
 * @returns {boolean[]}
 */
export function majorityFilter(flags, width) {
  return Array.from(medianFilter(Array.from(flags, (f) => (f ? 1 : 0)), width), (v) => v > 0.5);
}
