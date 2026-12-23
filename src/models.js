// Forecasting models. Each model: { name, minLength(m), fit(y, m) -> { forecast(h), fitted, params } }.
// `fitted[i]` is the one-step-ahead prediction of y[i] made from y[0..i-1] (null where undefined).
import { mean, median, theilSen } from './stats.js';

const grid = (lo, hi, n) => Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1));

export const naive = {
  name: 'naive',
  description: 'last value repeated',
  minLength: () => 2,
  fit(y) {
    const last = y[y.length - 1];
    return { forecast: (h) => Array(h).fill(last), fitted: y.map((_, i) => (i ? y[i - 1] : null)), params: {} };
  },
};

export const seasonalNaive = {
  name: 'seasonal_naive',
  description: 'value from the same point of the previous season',
  minLength: (m) => (m > 1 ? m + 1 : Infinity),
  fit(y, m) {
    const n = y.length;
    return {
      forecast: (h) => Array.from({ length: h }, (_, k) => y[n - m + (k % m)]),
      fitted: y.map((_, i) => (i >= m ? y[i - m] : null)),
      params: { m },
    };
  },
};

export const drift = {
  name: 'drift',
  description: 'straight line from the first to the last value',
  minLength: () => 3,
  fit(y) {
    const n = y.length, slope = (y[n - 1] - y[0]) / (n - 1);
    return {
      forecast: (h) => Array.from({ length: h }, (_, k) => y[n - 1] + slope * (k + 1)),
      fitted: y.map((_, i) => (i ? y[i - 1] + slope : null)),
      params: { slope },
    };
  },
};

/** Holt's linear trend with optional damping; alpha/beta/phi chosen by one-step SSE. */
function holtRun(y, a, b, phi) {
  let l = y[0], t = y[1] - y[0], sse = 0;
  const fitted = [null];
  for (let i = 1; i < y.length; i++) {
    const f = l + phi * t;
    fitted.push(f);
    sse += (y[i] - f) ** 2;
    const lPrev = l;
    l = a * y[i] + (1 - a) * (l + phi * t);
    t = b * (l - lPrev) + (1 - b) * phi * t;
  }
  return { l, t, sse, fitted };
}

export const holt = {
  name: 'holt_damped',
  description: 'exponential smoothing with a damped trend, no seasonality',
  minLength: () => 6,
  fit(y) {
    let best = null;
    for (const a of grid(0.05, 0.95, 10)) for (const b of grid(0.01, 0.5, 6)) for (const phi of [0.8, 0.9, 0.95, 0.98]) {
      const r = holtRun(y, a, b, phi);
      if (!best || r.sse < best.sse) best = { ...r, a, b, phi };
    }
    const { l, t, phi } = best;
    return {
      forecast: (h) => {
        const out = []; let damp = 0;
        for (let k = 1; k <= h; k++) { damp += phi ** k; out.push(l + damp * t); }
        return out;
      },
      fitted: best.fitted,
      params: { alpha: best.a, beta: best.b, phi },
    };
  },
};

/** Additive Holt-Winters. Initial state from the first two seasons. */
function hwRun(y, m, a, b, g, phi, keepFitted) {
  const s1 = y.slice(0, m), s2 = y.slice(m, 2 * m);
  let l = mean(s1), t = (mean(s2) - mean(s1)) / m;
  const s = s1.map((v) => v - l);
  let sse = 0;
  const fitted = keepFitted ? Array(m).fill(null) : null;
  for (let i = m; i < y.length; i++) {
    const si = s[i % m];
    const f = l + phi * t + si;
    if (keepFitted) fitted.push(f);
    sse += (y[i] - f) ** 2;
    const lPrev = l;
    l = a * (y[i] - si) + (1 - a) * (l + phi * t);
    t = b * (l - lPrev) + (1 - b) * phi * t;
    s[i % m] = g * (y[i] - l) + (1 - g) * si;
  }
  return { l, t, s, sse, fitted, n: y.length };
}

export const holtWinters = {
  name: 'holt_winters',
  description: 'additive Holt-Winters: level, damped trend and one seasonal cycle',
  minLength: (m) => (m > 1 ? 2 * m + 2 : Infinity),
  fit(y, m) {
    let best = null;
    for (const a of grid(0.05, 0.9, 8)) for (const b of [0.001, 0.01, 0.05, 0.15]) for (const g of grid(0.05, 0.6, 6)) for (const phi of [0.9, 0.98]) {
      const r = hwRun(y, m, a, b, g, phi, false);
      if (!best || r.sse < best.sse) best = { a, b, g, phi, sse: r.sse };
    }
    const r = hwRun(y, m, best.a, best.b, best.g, best.phi, true);
    const { l, t, s, n } = r, phi = best.phi;
    return {
      forecast: (h) => {
        const out = []; let damp = 0;
        for (let k = 1; k <= h; k++) { damp += phi ** k; out.push(l + damp * t + s[(n + k - 1) % m]); }
        return out;
      },
      fitted: r.fitted,
      params: { alpha: best.a, beta: best.b, gamma: best.g, phi, m },
    };
  },
};

/**
 * Seasonal regression: linear trend plus a per-phase mean, fitted on the last `window` seasons.
 * Simple, stable baseline for strongly seasonal data with a slow trend.
 */
export const seasonalTrend = {
  name: 'seasonal_trend',
  description: 'linear trend plus average seasonal profile from recent seasons',
  minLength: (m) => (m > 1 ? 3 * m : Infinity),
  fit(y, m) {
    const n = y.length, seasons = Math.min(Math.floor(n / m), m >= 48 ? 8 : 26);
    const start = n - seasons * m, seg = y.slice(start);
    // robust detrend (Theil-Sen) and a median seasonal profile, so outages don't skew either
    const slope = theilSen(seg);
    const icpt = median(seg.map((v, i) => v - slope * i));
    const buckets = Array.from({ length: m }, () => []);
    seg.forEach((v, i) => buckets[(start + i) % m].push(v - (icpt + slope * i)));
    const prof = buckets.map((b) => (b.length ? median(b) : 0));
    const lvl = median(prof);
    for (let p = 0; p < m; p++) prof[p] -= lvl;
    const at = (i) => icpt + lvl + slope * (i - start) + prof[i % m];
    return {
      forecast: (h) => Array.from({ length: h }, (_, k) => at(n + k)),
      fitted: y.map((_, i) => (i >= start ? at(i) : null)),
      params: { slope, m, window_seasons: Math.round(seg.length / m) },
    };
  },
};

export const MODELS = [naive, seasonalNaive, drift, holt, holtWinters, seasonalTrend];
export const byName = (name) => MODELS.find((x) => x.name === name);
