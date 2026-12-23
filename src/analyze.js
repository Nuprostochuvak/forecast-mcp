// High-level API used by the CLI and the MCP server.
import { readFileSync } from 'node:fs';
import { toSeries, detectSeasons, describe } from './series.js';
import { forecast } from './backtest.js';
import { detectAnomalies } from './anomaly.js';
import { queryClickHouse } from './clickhouse.js';
import { fetchEia } from './eia.js';
import { round } from './stats.js';

/** Load a series from { path | csv | values | rows | clickhouse_sql | eia_region }. */
export async function load(src) {
  if (src.path) return toSeries({ ...src, csv: readFileSync(src.path, 'utf8') });
  if (src.eia_region) {
    const days = Math.min(Math.max(Number(src.eia_days) || 60, 7), 365);
    return toSeries({ rows: await fetchEia({ respondent: src.eia_region, type: src.eia_type || 'D', startMs: Date.now() - days * 864e5 }) });
  }
  if (src.clickhouse_sql) return toSeries({ rows: await queryClickHouse(src.clickhouse_sql) });
  return toSeries(src);
}

export function seasonFor(series, m) {
  return m && m > 0 ? m : detectSeasons(series.y, series.unit, series.step).at(-1);
}

/** Default horizon: one base cycle (a day for hourly data, a week for daily data), else 12 steps. */
export function defaultHorizon(series, m) {
  const ss = detectSeasons(series.y, series.unit, series.step);
  return ss[0] > 1 && m % ss[0] === 0 ? ss[0] : m > 1 ? m : 12;
}

const stamp = (series, k) => (series.t && series.step ? new Date(series.t[series.t.length - 1] + (k + 1) * series.step).toISOString() : null);

/**
 * Replace anomalous points with the robust baseline so one outage doesn't drag the forecast down.
 * The anomalies are still reported separately; only the model's training copy is cleaned.
 */
export function cleaned(series, m, threshold = 4) {
  const a = detectAnomalies(series, m, { threshold, maxEpisodes: Infinity });
  return { y: a._filled, replaced: a.flagged_indices.length };
}

export function runForecast(series, { horizon, season, model = 'auto', levels = [80, 95], folds, clean = false, threshold } = {}) {
  const m = seasonFor(series, season);
  const h = horizon || defaultHorizon(series, m);
  // enough backtest windows for a stable model choice and >= 8 errors per step for the intervals
  folds = folds || Math.max(8, Math.ceil(60 / h));
  const c = clean ? cleaned(series, m, threshold) : { y: series.y, replaced: 0 };
  const f = forecast(c.y, { m, horizon: h, folds, model, levels });
  const rows = f.point.map((p, k) => {
    const r = { step: k + 1, time: stamp(series, k), forecast: round(p) };
    for (const iv of f.intervals) { r[`lo${iv.level}`] = round(iv.lower[k]); r[`hi${iv.level}`] = round(iv.upper[k]); }
    return r;
  });
  const best = f.backtest.find((b) => b.model === f.model);
  const naive = f.backtest.find((b) => b.model === (m > 1 ? 'seasonal_naive' : 'naive'));
  return {
    model: f.model, params: f.params, season_length: m, horizon: h, anomalies_cleaned_before_fit: c.replaced,
    accuracy: best, baseline: naive && naive.model !== f.model ? naive : undefined,
    improvement_vs_baseline_pct: naive && best && naive.model !== f.model ? round(100 * (1 - best.mae / naive.mae), 1) : undefined,
    forecast: rows, models_compared: f.backtest,
    _point: f.point, _intervals: f.intervals,
  };
}

export function analyze(series, opts = {}) {
  const m = seasonFor(series, opts.season);
  return {
    summary: describe(series, m),
    forecast: runForecast(series, { ...opts, season: m }),
    anomalies: detectAnomalies(series, m, { threshold: opts.threshold }),
  };
}

/** Remove internal fields (arrays meant for charts) before printing or sending to a model. */
export function publicView(obj) {
  return JSON.parse(JSON.stringify(obj, (k, v) => (k.startsWith('_') || k === 'flagged_indices' ? undefined : v)));
}
