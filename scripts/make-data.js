#!/usr/bin/env node
// Generates synthetic datasets with known structure and known anomalies (ground truth in data/*.truth.json).
// Seeded, so the evaluation in docs/eval.md is reproducible.
import { writeFileSync, mkdirSync } from 'node:fs';

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
const gauss = (r) => Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());

function write(name, t0, stepMs, y, anomalies, meta) {
  mkdirSync('data', { recursive: true });
  const csv = ['time,value', ...y.map((v, i) => `${new Date(t0 + i * stepMs).toISOString()},${v.toFixed(2)}`)].join('\n');
  writeFileSync(`data/${name}.csv`, csv + '\n');
  writeFileSync(`data/${name}.truth.json`, JSON.stringify({ ...meta, anomalies }, null, 2) + '\n');
}

function inject(y, r, count, { minGap, kinds }) {
  const out = [];
  const used = new Set();
  while (out.length < count) {
    const i = Math.floor(r() * (y.length - 60)) + 30;
    if ([...used].some((u) => Math.abs(u - i) < minGap)) continue;
    used.add(i);
    const kind = kinds[out.length % kinds.length];
    if (kind === 'spike') { const d = (r() > 0.5 ? 1 : -1) * (6 + r() * 6); y[i] += d * meta.sigma; out.push({ index: i, kind, length: 1 }); }
    if (kind === 'outage') { const len = 2 + Math.floor(r() * 3); for (let k = 0; k < len; k++) y[i + k] *= 0.25; out.push({ index: i, kind, length: len }); }
    if (kind === 'surge') { const len = 3; for (let k = 0; k < len; k++) y[i + k] *= 1.6; out.push({ index: i, kind, length: len }); }
  }
  return out.sort((a, b) => a.index - b.index);
}
const meta = { sigma: 4 };

// 1) hourly service load: 10 weeks, daily + weekly cycle, slow growth, noise, 14 anomalies
{
  const r = rng(42), n = 24 * 7 * 10, y = [];
  for (let i = 0; i < n; i++) {
    const h = i % 24, d = Math.floor(i / 24) % 7;
    const daily = 30 * Math.sin((2 * Math.PI * (h - 8)) / 24);
    const weekend = d >= 5 ? -18 : 0;
    y.push(120 + 0.015 * i + daily + weekend + meta.sigma * gauss(r));
  }
  const truth = inject(y, r, 14, { minGap: 40, kinds: ['spike', 'outage', 'surge'] });
  write('hourly_load', Date.UTC(2026, 8, 7), 3600e3, y, truth, { description: 'hourly service load, daily+weekly seasonality, trend 0.015/h, noise sd 4', season: 24, weekly_season: 168 });
}

// 2) daily orders: 2 years, weekly cycle, trend, noise, 10 anomalies
{
  const r = rng(7), n = 730, y = [];
  for (let i = 0; i < n; i++) {
    const d = i % 7;
    const weekly = [0, 4, 6, 6, 10, 22, 14][d];
    y.push(200 + 0.12 * i + weekly + 6 * gauss(r));
  }
  meta.sigma = 6;
  const truth = inject(y, r, 10, { minGap: 30, kinds: ['spike', 'outage'] });
  write('daily_orders', Date.UTC(2025, 0, 1), 86400e3, y, truth, { description: 'daily orders, weekly seasonality, trend 0.12/day, noise sd 6', season: 7 });
}

// 3) no seasonality: AR(1) around a damped random walk, no anomalies
{
  const r = rng(3), n = 400, y = [];
  let level = 50, e = 0;
  for (let i = 0; i < n; i++) { level += 0.3 * gauss(r); e = 0.6 * e + gauss(r); y.push(level + e); }
  write('random_walk', Date.UTC(2026, 0, 1), 86400e3, y, [], { description: 'random walk plus AR(1) noise, no seasonality', season: 1 });
}
console.log('wrote data/hourly_load, data/daily_orders, data/random_walk');
