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
  constructor({ warmup = 200, season, unit, stepMs, threshold = 4, cycles = 5, refractory } = {}) {
    Object.assign(this, { warmup, season, unit, stepMs, threshold, cycles, refractoryOpt: refractory });
    this.y = []; this.dev = []; this.res = [];
    this.scale = null; this.center = 0; this.quiet = 0;
  }

  _setup() {
    const m = this.season || detectSeason(this.y, this.unit, this.stepMs);
    this.m = m > 1 && this.y.length >= 2 * m ? m : 1;
    this.levelWin = this.m > 1 ? Math.max(12, Math.round(this.m / 4)) : 24;
    this.scaleWin = Math.max(10 * this.m, 500);
    this.refractory = this.refractoryOpt ?? Math.max(30, this.m);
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
        const tail = quantile(recent.map((x) => Math.abs(x - this.center)), 0.99) / 2.576;
        this.scale = Math.max(mad(recent), tail);
      }
    }
    this.res.push(r);
    const floor = 1e-6 * (Math.abs(expected) || 1);
    const sc = Math.max(this.scale || 0, floor);
    const z = this.scale === null ? 0 : (r - this.center) / sc;
    let score = Math.abs(z) / (Math.abs(z) + this.threshold);
    let alarm = false;
    if (this.quiet > 0) { this.quiet--; score = 0; }
    else if (score >= 0.5) { alarm = true; this.quiet = this.refractory; }
    return { score, z, expected, alarm };
  }
}

/** Score a whole series causally (convenience for files and benchmarks). */
export function streamScores(values, opts = {}) {
  const d = new StreamDetector(opts);
  return values.map((v) => d.update(v));
}
