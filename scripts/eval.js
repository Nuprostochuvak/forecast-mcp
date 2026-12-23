#!/usr/bin/env node
// Honest evaluation on the synthetic datasets (run `npm run data` first).
// Forecasts: 8 rolling holdout windows at the end of each series; model choice happens on the training
// part only, so the holdout is never seen. Anomalies: episode-level precision/recall against ground truth.
import { readFileSync, writeFileSync } from 'node:fs';
import { load, runForecast, seasonFor, defaultHorizon } from '../src/analyze.js';
import { detectAnomalies } from '../src/anomaly.js';
import { mean, round } from '../src/stats.js';

const SETS = ['hourly_load', 'daily_orders', 'random_walk'];
const out = { forecasts: [], anomalies: [] };

for (const name of SETS) {
  const full = await load({ path: `data/${name}.csv` });
  const truth = JSON.parse(readFileSync(`data/${name}.truth.json`, 'utf8'));
  const m = seasonFor(full);
  const h = defaultHorizon(full, m);
  const WINDOWS = Math.max(8, Math.ceil(200 / h)); // at least ~200 holdout points per dataset
  for (const clean of [false, true]) {
    const bad = new Set(truth.anomalies.flatMap((a) => Array.from({ length: a.length }, (_, k) => a.index + k)));
    const acc = { all: { m: [], b: [], c80: [], c95: [] }, normal: { m: [], b: [], c80: [], c95: [] } };
    const models = {};
    for (let w = WINDOWS; w >= 1; w--) {
      const cut = full.y.length - w * h;
      const train = { ...full, y: full.y.slice(0, cut), t: full.t?.slice(0, cut) };
      const actual = full.y.slice(cut, cut + h);
      const f = runForecast(train, { season: m, horizon: h, clean });
      models[f.model] = (models[f.model] || 0) + 1;
      const base = m > 1 ? actual.map((_, k) => train.y[cut - m + (k % m)]) : actual.map(() => train.y[cut - 1]);
      const [i80, i95] = f._intervals;
      actual.forEach((a, k) => {
        for (const key of bad.has(cut + k) ? ['all'] : ['all', 'normal']) {
          const r = acc[key];
          r.m.push(Math.abs(a - f._point[k])); r.b.push(Math.abs(a - base[k]));
          r.c80.push(a >= i80.lower[k] && a <= i80.upper[k] ? 1 : 0);
          r.c95.push(a >= i95.lower[k] && a <= i95.upper[k] ? 1 : 0);
        }
      });
    }
    out.forecasts.push({
      dataset: name, season: m, horizon: h, clean_before_fit: clean, windows: WINDOWS,
      models_chosen: models,
      mae: round(mean(acc.all.m)), baseline_mae: round(mean(acc.all.b)),
      improvement_pct: round(100 * (1 - mean(acc.all.m) / mean(acc.all.b)), 1),
      mae_normal: round(mean(acc.normal.m)), baseline_mae_normal: round(mean(acc.normal.b)),
      improvement_normal_pct: round(100 * (1 - mean(acc.normal.m) / mean(acc.normal.b)), 1),
      coverage80: round(100 * mean(acc.all.c80), 1), coverage95: round(100 * mean(acc.all.c95), 1),
      coverage80_normal: round(100 * mean(acc.normal.c80), 1), coverage95_normal: round(100 * mean(acc.normal.c95), 1),
      holdout_points: acc.all.m.length,
    });
  }

  for (const threshold of [3, 3.5, 4, 5]) {
    const a = detectAnomalies(full, m, { threshold, maxEpisodes: Infinity });
    const hit = (ep, t) => ep.start_index <= t.index + t.length && ep.end_index >= t.index - 1;
    const tp = a.episodes.filter((ep) => truth.anomalies.some((t) => hit(ep, t))).length;
    const found = truth.anomalies.filter((t) => a.episodes.some((ep) => hit(ep, t))).length;
    out.anomalies.push({
      dataset: name, threshold, true_anomalies: truth.anomalies.length, flagged_episodes: a.episodes.length,
      recall: truth.anomalies.length ? round(found / truth.anomalies.length, 3) : null,
      precision: a.episodes.length ? round(tp / a.episodes.length, 3) : null,
      false_alarms: a.episodes.length - tp,
      false_alarms_per_1000_points: round((1000 * (a.episodes.length - tp)) / full.y.length, 2),
    });
  }
}

writeFileSync('docs/eval-results.json', JSON.stringify(out, null, 2) + '\n');
console.table(out.forecasts.map(({ models_chosen, ...r }) => ({ ...r, models: Object.entries(models_chosen).map(([k, v]) => `${k}×${v}`).join(' ') })));
console.table(out.anomalies);
