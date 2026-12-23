#!/usr/bin/env node
// Run the streaming detector on the Numenta Anomaly Benchmark and write NAB result files.
//   git clone https://github.com/numenta/NAB && node scripts/nab.js NAB
//   cd NAB && python run.py -d forecastMcp --optimize --score --normalize
// Scores are causal: each point sees only earlier points. The warm-up equals NAB's probationary
// period (15% of the file, at most 750 points), the same allowance every NAB detector gets.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StreamDetector } from '../src/stream.js';

const root = process.argv[2] || 'NAB';
const name = process.argv[3] || 'forecastMcp';
const windows = JSON.parse(readFileSync(join(root, 'labels/combined_windows.json'), 'utf8'));
const toMs = (s) => Date.parse(s.replace(' ', 'T') + 'Z');

let files = 0, points = 0;
const t0 = Date.now();
for (const cat of readdirSync(join(root, 'data'))) {
  const dir = join(root, 'data', cat);
  if (!statSync(dir).isDirectory()) continue;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.csv'))) {
    const lines = readFileSync(join(dir, f), 'utf8').trim().split(/\r?\n/).slice(1);
    const rows = lines.map((l) => { const [ts, v] = l.split(','); return { ts, v: Number(v) }; });
    const n = rows.length;
    const diffs = rows.slice(1, 200).map((r, i) => toMs(r.ts) - toMs(rows[i].ts));
    const counts = new Map(); diffs.forEach((d) => counts.set(d, (counts.get(d) || 0) + 1));
    const stepMs = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
    const warmup = Math.floor(Math.min(0.15 * n, 0.15 * 5000));
    const det = new StreamDetector({ warmup, stepMs });
    const wins = (windows[`${cat}/${f}`] || []).map(([a, b]) => [toMs(a), toMs(b)]);
    const out = ['timestamp,value,anomaly_score,label'];
    for (const r of rows) {
      const { score } = det.update(r.v);
      const t = toMs(r.ts);
      const label = wins.some(([a, b]) => t >= a && t <= b) ? 1 : 0;
      out.push(`${r.ts},${r.v},${score.toFixed(6)},${label}`);
    }
    mkdirSync(join(root, 'results', name, cat), { recursive: true });
    writeFileSync(join(root, 'results', name, cat, `${name}_${f}`), out.join('\n') + '\n');
    files++; points += n;
    console.log(`${cat}/${f}: ${n} points, season ${det.m}`);
  }
}
console.log(`${files} files, ${points} points in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
