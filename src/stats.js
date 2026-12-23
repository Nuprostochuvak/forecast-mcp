// Small numeric helpers. No dependencies.

export const sum = (a) => a.reduce((s, x) => s + x, 0);
export const mean = (a) => (a.length ? sum(a) / a.length : NaN);

export function variance(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return sum(a.map((x) => (x - m) ** 2)) / (a.length - 1);
}
export const std = (a) => Math.sqrt(variance(a));

export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = Float64Array.from(a).sort(); // typed sort: numeric and much faster
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
export const median = (a) => quantile(a, 0.5);

/** Median absolute deviation, scaled to match the standard deviation of a normal distribution. */
export function mad(a) {
  const m = median(a);
  return 1.4826 * median(a.map((x) => Math.abs(x - m)));
}

/** Autocorrelation at a given lag. */
export function acf(a, lag) {
  const n = a.length;
  if (lag <= 0 || lag >= n - 1) return 0;
  const m = mean(a);
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    den += (a[i] - m) ** 2;
    if (i + lag < n) num += (a[i] - m) * (a[i + lag] - m);
  }
  return den === 0 ? 0 : num / den;
}

/**
 * Centered moving median. Near the edges the window keeps its full width (it slides inward
 * instead of shrinking), so a window that spans whole seasons still does at the ends.
 */
export function movingMedian(a, w) {
  const n = a.length, width = Math.min(w, n), half = Math.floor(width / 2);
  return a.map((_, i) => {
    const lo = Math.min(Math.max(0, i - half), n - width);
    return median(a.slice(lo, lo + width));
  });
}

/** Theil-Sen slope on (at most) `cap` evenly spaced points, robust to outliers. */
export function theilSen(a, cap = 300) {
  const step = Math.max(1, Math.floor(a.length / cap));
  const pts = [];
  for (let i = 0; i < a.length; i += step) pts.push([i, a[i]]);
  const slopes = [];
  for (let i = 0; i < pts.length; i++)
    for (let j = i + 1; j < pts.length; j++) slopes.push((pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]));
  return slopes.length ? median(slopes) : 0;
}

export const round = (x, d = 3) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);
