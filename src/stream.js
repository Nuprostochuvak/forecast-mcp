// Streaming (causal) anomaly scoring: every score uses only the values seen so far.
// For live monitoring, and for benchmarks such as NAB that require real-time detection.
//
// Expected value at step i = median of the same phase over the last K cycles (seasonal baseline),
// shifted by the recent median deviation from that baseline (level). The residual is scaled by the
// MAD of recent residuals. The season length is detected once, from the warm-up data only.
import { detectSeason } from './series.js';
import { mad, median, quantile } from './stats.js';

export class StreamDetector {
  /**
   * @param {object} o
   * @param {number} o.warmup      points to see before scoring (season is detected from these)
   * @param {number} [o.season]    season length; omit to detect from the warm-up data
   * @param {string} [o.unit]      time unit name ('5min', 'hour', ...) to help detection
   * @param {number} [o.stepMs]    time step in ms, to help detection
   * @param {number} [o.threshold] robust sigmas that count as an alarm (score 0.5), default 4
   * @param {number} [o.cycles]    cycles in the seasonal median, default 5
   * @param {number} [o.refractory] steps to stay quiet after an alarm; default one season (min 30)
   */
  constructor({ warmup = 200, season, unit, stepMs, threshold = 4, cycles = 5, refractory, refractoryCycles = 1,
    tailQ = 0.999, scaleMin = 500, mode = 'point', shortWin = 10, longWin = 2000 } = {}) {
    Object.assign(this, { warmup, season, unit, stepMs, threshold, cycles, refractoryOpt: refractory, refractoryCycles,
      tailQ, scaleMin, mode, shortWin, longWin });
    this.y = []; this.dev = []; this.res = []; this.raw = []; this.rawSum = 0; this.lt = null;
    this.scale = null; this.center = 0; this.quiet = 0;
  }

  _setup() {
    const m = this.season || detectSeason(this.y, this.unit, this.stepMs);
    this.m = m > 1 && this.y.length >= 2 * m ? m : 1;
    this.levelWin = this.m > 1 ? Math.max(12, Math.round(this.m / 4)) : 24;
    this.scaleWin = Math.max(10 * this.m, this.scaleMin);
    this.refractory = this.refractoryOpt ?? Math.max(30, Math.round(this.refractoryCycles * this.m));
    this.redetectAt = this.m > 1 || this.season ? Infinity : this.y.length + 500;
  }

  _base(i) {
    const { m, y } = this;
    if (m <= 1) return median(y.slice(Math.max(0, i - this.levelWin), i));
    const same = [];
    for (let k = 1; k <= this.cycles && i - k * m >= 0; k++) same.push(y[i - k * m]);
    return median(same);
  }

  /** Feed one value; returns { score (0..1), z, expected, alarm }. score is 0.5 at the threshold. */
  update(v) {
    const i = this.y.length;
    this.y.push(v);
    if (i < this.warmup) { this.dev.push(0); return { score: 0, z: 0, expected: null, alarm: false }; }
    if (this.m === undefined) this._setup();
    // no cycle yet: look again as more history arrives (a daily cycle in 5-minute data needs 3 days)
    if (i >= this.redetectAt) {
      const m = detectSeason(this.y.slice(-5000), this.unit, this.stepMs);
      if (m > 1) { this.season = m; const keep = this.dev; this._setup(); this.dev = keep; this.res = []; this.scale = null; }
      else this.redetectAt = i + 500;
    }
    const pb = this._base(i);
    const level = this.m > 1 ? median(this.dev.slice(Math.max(0, i - this.levelWin), i)) : 0;
    const expected = pb + level;
    this.dev.push(v - pb);
    const r = v - expected;
    if (this.scale === null || this.res.length % 25 === 0) {
      const recent = this.res.slice(-this.scaleWin);
      if (recent.length >= 20) {
        this.center = median(recent);
        // robust sigma, but never below what the tail implies: heavy-tailed metrics (tweets,
        // CPU bursts) have a small MAD and would otherwise alarm all the time
        const zq = probit(0.5 + this.tailQ / 2); // |x| quantile of a normal, so a normal series keeps its sigma
        const tail = this.tailQ > 0 ? quantile(recent.map((x) => Math.abs(x - this.center)), this.tailQ) / zq : 0;
        this.scale = Math.max(mad(recent), tail);
      }
    }
    this.res.push(r);
    const floor = 1e-6 * (Math.abs(expected) || 1);
    const sc = Math.max(this.scale || 0, floor);
    const z = this.scale === null ? 0 : (r - this.center) / sc;
    let score = Math.abs(z) / (Math.abs(z) + this.threshold);
    if (this.mode !== 'point' && this.scale !== null) {
      const l = this._likelihood(score);
      score = this.mode === 'likelihood' ? l : Math.max(score, l);
    }
    let alarm = false;
    if (this.quiet > 0) { this.quiet--; score = 0; }
    else if (score >= 0.5) { alarm = true; this.quiet = this.refractory; }
    return { score, z, expected, alarm };
  }
}

/**
 * Anomaly likelihood (the idea used by Numenta's HTM detector): how unusual the mean of the last few
 * point scores is, against the mean and spread of point scores over a long recent window. One
 * noisy spike moves the short mean little; a run of large errors moves it a lot.
 */
StreamDetector.prototype._likelihood = function (r) {
  this.raw.push(r); this.rawSum += r;
  const k = this.shortWin, n = this.raw.length;
  if (n > k) this.rawSum -= this.raw[n - 1 - k];
  if (n < Math.max(100, 3 * k)) return 0;
  if (this.lt === null || n % 25 === 0) {
    const w = this.raw.slice(-this.longWin);
    const mu = w.reduce((a, b) => a + b, 0) / w.length;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - mu) ** 2, 0) / w.length) || 1e-6;
    this.lt = { mu, sd: Math.max(sd, 0.03) };
  }
  const short = this.rawSum / Math.min(k, n);
  const zz = (short - this.lt.mu) / (this.lt.sd / Math.sqrt(1)); // spread of single scores: conservative
  const tail = 0.5 * erfc(zz / Math.SQRT2);                       // P(short mean this high by chance)
  return Math.min(1, Math.log(1.0000000001 - (1 - tail)) / Math.log(1e-10)) ;
};

/** Inverse standard normal CDF (Acklam's approximation, |error| < 1.2e-9). */
function probit(p) {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const q = Math.min(p, 1 - p);
  if (q < 0.02425) {
    const r = Math.sqrt(-2 * Math.log(q));
    const x = (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
    return p < 0.5 ? x : -x;
  }
  const r = (p - 0.5), t = r * r;
  return (((((a[0] * t + a[1]) * t + a[2]) * t + a[3]) * t + a[4]) * t + a[5]) * r / (((((b[0] * t + b[1]) * t + b[2]) * t + b[3]) * t + b[4]) * t + 1);
}

function erfc(x) {
  const t = 1 / (1 + 0.5 * Math.abs(x));
  const y = t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
    t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? y : 2 - y;
}

/** Score a whole series causally (convenience for files and benchmarks). */
export function streamScores(values, opts = {}) {
  const d = new StreamDetector(opts);
  return values.map((v) => d.update(v));
}
