// Anomaly detection on the remainder of a robust decomposition (moving-median trend + median seasonal profile).
// Medians keep a spike from bending the baseline, so the spike itself stands out.
import { decompose } from './series.js';
import { mad, median, round } from './stats.js';

/**
 * Flags points whose remainder is more than `threshold` robust standard deviations from typical.
 * Consecutive flagged points are merged into one episode.
 */
export function detectAnomalies(series, m, { threshold = 4, maxEpisodes = 50 } = {}) {
  const { y, t } = series;
  // Pass 1 finds the obvious outliers; pass 2 rebuilds the baseline without them, so a long or deep
  // outage can't drag the moving median and make its neighbours look anomalous too.
  let base = y, trend, seasonal, scale, center, flagged = [];
  for (let pass = 0; pass < 2; pass++) {
    ({ trend, seasonal } = decompose(base, m));
    if (pass === 0) {
      // noise scale from the first pass: MAD already ignores outliers, and keeping it fixed
      // stops the cleaned second pass from shrinking sigma and over-flagging
      const r = y.map((v, i) => v - trend[i] - seasonal[i]);
      center = median(r);
      scale = mad(r) || 1e-9;
    }
    flagged = [];
    y.forEach((v, i) => {
      const z = (v - trend[i] - seasonal[i] - center) / scale;
      if (Math.abs(z) >= threshold) flagged.push({ i, z, expected: trend[i] + seasonal[i] });
    });
    const bad = new Set(flagged.map((f) => f.i));
    // fill flagged points from the same phase one cycle away (an unaffected value), not from the
    // baseline that the anomaly itself may have bent
    const lag = m > 1 ? m : 1;
    const fill = (i) => {
      for (let k = 1; k <= 3; k++) {
        if (i - k * lag >= 0 && !bad.has(i - k * lag)) return y[i - k * lag];
        if (i + k * lag < y.length && !bad.has(i + k * lag)) return y[i + k * lag];
      }
      return trend[i] + seasonal[i];
    };
    base = y.map((v, i) => (bad.has(i) ? fill(i) : v));
  }
  const episodes = [];
  for (const f of flagged) {
    const last = episodes[episodes.length - 1];
    if (last && f.i - last.end <= 1) { last.end = f.i; last.points.push(f); }
    else episodes.push({ start: f.i, end: f.i, points: [f] });
  }
  const out = episodes.map((e) => {
    const peak = e.points.reduce((a, b) => (Math.abs(b.z) > Math.abs(a.z) ? b : a));
    return {
      start_index: e.start, end_index: e.end, length: e.end - e.start + 1,
      start: t ? new Date(t[e.start]).toISOString() : null,
      end: t ? new Date(t[e.end]).toISOString() : null,
      direction: peak.z > 0 ? 'spike' : 'dip',
      peak_index: peak.i, peak_value: round(y[peak.i]), expected: round(peak.expected),
      deviation: round(y[peak.i] - peak.expected), z: round(peak.z, 2),
    };
  }).sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  return {
    threshold, season_length: m, robust_sigma: round(scale),
    anomalous_points: flagged.length, episodes: out.slice(0, maxEpisodes), truncated: Math.max(0, out.length - maxEpisodes),
    flagged_indices: flagged.map((f) => f.i),
    _filled: base, // the series with anomalies filled from neighbouring cycles
  };
}
