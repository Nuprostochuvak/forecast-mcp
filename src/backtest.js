// Rolling-origin backtest, automatic model choice and empirical prediction intervals.
import { MODELS, byName } from './models.js';
import { mean, median, quantile, round } from './stats.js';

/** Mean absolute error of the seasonal naive (or naive) forecast on the training data: the MASE scale. */
export function maseScale(y, m) {
  const lag = m > 1 && y.length > m ? m : 1;
  let s = 0;
  for (let i = lag; i < y.length; i++) s += Math.abs(y[i] - y[i - lag]);
  return s / (y.length - lag) || 1;
}

function metrics(actual, pred, scale) {
  const err = actual.map((a, i) => a - pred[i]);
  const abs = err.map(Math.abs);
  const smape = mean(actual.map((a, i) => (Math.abs(a) + Math.abs(pred[i]) === 0 ? 0 : (2 * abs[i]) / (Math.abs(a) + Math.abs(pred[i])))));
  return { mae: mean(abs), rmse: Math.sqrt(mean(err.map((e) => e * e))), smape: 100 * smape, mase: mean(abs) / scale };
}

/**
 * Train on y[0..origin), forecast `horizon` steps, repeat for `folds` origins that end at the series end.
 * Returns averaged metrics plus every error by horizon step (used for intervals).
 */
export function backtest(model, y, { m = 1, horizon = 12, folds = 5 } = {}) {
  const n = y.length;
  const fits = [];
  const errorsByStep = Array.from({ length: horizon }, () => []);
  const all = { mae: [], rmse: [], smape: [], mase: [] };
  for (let f = folds; f >= 1; f--) {
    const origin = n - f * horizon;
    if (origin < model.minLength(m)) continue;
    const train = y.slice(0, origin), actual = y.slice(origin, origin + horizon);
    const pred = model.fit(train, m).forecast(actual.length);
    const met = metrics(actual, pred, maseScale(train, m));
    for (const k of Object.keys(all)) all[k].push(met[k]);
    actual.forEach((a, i) => errorsByStep[i].push(a - pred[i]));
    fits.push({ origin, ...met });
  }
  if (!fits.length) return null;
  const avg = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, mean(v)]));
  return { model: model.name, folds: fits.length, horizon, ...avg, errorsByStep };
}

/** Candidate models that have enough data for this series. */
export function candidates(n, m, { horizon = 12, folds = 5 } = {}) {
  return MODELS.filter((mod) => mod.minLength(m) <= n - horizon * Math.min(folds, 2));
}

/** Backtest every candidate; best = lowest MASE (ties go to the earlier, simpler model). */
export function compareModels(y, opts = {}) {
  const { m = 1 } = opts;
  const rows = candidates(y.length, m, opts).map((mod) => backtest(mod, y, opts)).filter(Boolean);
  rows.sort((a, b) => a.mase - b.mase);
  return rows;
}

/**
 * Prediction intervals from backtest errors (empirical, distribution-free).
 * Errors are divided by a robust scale of their horizon step (MAD, smoothed over neighbouring steps), pooled across steps, and the conformal
 * quantile of the pooled |z| (with the finite-sample (n+1) correction) is scaled back per step.
 * Pooling gives enough samples for a 95% band even with a handful of backtest windows.
 */
export function intervals(point, errorsByStep, levels = [80, 95]) {
  // robust per-step scale (one outage in one backtest window must not blow up a whole step),
  // smoothed across neighbouring steps
  const robust = (e) => 1.4826 * median(e.map(Math.abs));
  const fallback = robust(errorsByStep.flat()) || 1;
  const raw = errorsByStep.map((e) => (e.length ? robust(e) : NaN)).map((r) => (Number.isFinite(r) && r > 0 ? r : fallback));
  const scale = raw.map((_, k) => median(raw.slice(Math.max(0, k - 2), k + 3)));
  const z = errorsByStep.flatMap((e, k) => e.map((x) => Math.abs(x) / scale[k]));
  return levels.map((lvl) => {
    const n = z.length;
    const q = Math.min(1, Math.ceil((n + 1) * (lvl / 100)) / n);
    const width = quantile(z, q);
    const lo = [], hi = [];
    point.forEach((p, k) => { const s = scale[Math.min(k, scale.length - 1)] * width; lo.push(p - s); hi.push(p + s); });
    return { level: lvl, lower: lo, upper: hi };
  });
}

/**
 * Full forecast: choose the model (or use the one named), refit on all data, add intervals.
 */
export function forecast(y, { m = 1, horizon = 12, folds = 5, model = 'auto', levels = [80, 95] } = {}) {
  const opts = { m, horizon, folds };
  let table = compareModels(y, opts);
  if (!table.length) throw new Error(`series too short (${y.length} points) for a ${horizon}-step backtest`);
  let chosen = table[0];
  if (model !== 'auto') {
    const mod = byName(model);
    if (!mod) throw new Error(`unknown model ${model}`);
    chosen = table.find((r) => r.model === model) || backtest(mod, y, opts);
    if (!chosen) throw new Error(`not enough data for ${model}`);
  }
  const fit = byName(chosen.model).fit(y, m);
  const point = fit.forecast(horizon);
  return {
    model: chosen.model,
    params: Object.fromEntries(Object.entries(fit.params).map(([k, v]) => [k, round(v, 4)])),
    point,
    intervals: intervals(point, chosen.errorsByStep, levels),
    backtest: table.map(({ errorsByStep, ...r }) => ({ ...r, mae: round(r.mae), rmse: round(r.rmse), smape: round(r.smape, 2), mase: round(r.mase) })),
    fitted: fit.fitted,
  };
}
