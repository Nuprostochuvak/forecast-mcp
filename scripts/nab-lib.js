// A JavaScript port of NAB's scorer (nab/sweeper.py + optimizer + normalisation), so detector
// settings can be tuned quickly on part of the corpus. Check it against the official scorer:
// `node scripts/nab-tune.js NAB --check` must reproduce the score NAB's run.py prints.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const PROFILES = {
  standard: { tp: 1, fn: 1, fp: 0.11 },
  reward_low_FP_rate: { tp: 1, fn: 1, fp: 0.22 },
  reward_low_FN_rate: { tp: 1, fn: 2, fp: 0.11 },
};

export const toMs = (s) => Date.parse(s.trim().replace(' ', 'T') + 'Z');

/** Load every NAB file: { key, ts[], values[], stepMs, windows: [[startIdx, endIdx]] }. */
export function loadCorpus(root) {
  const labels = JSON.parse(readFileSync(join(root, 'labels/combined_windows.json'), 'utf8'));
  const out = [];
  for (const cat of readdirSync(join(root, 'data')).sort()) {
    const dir = join(root, 'data', cat);
    if (!statSync(dir).isDirectory()) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.csv')).sort()) {
      const key = `${cat}/${f}`;
      const rows = readFileSync(join(dir, f), 'utf8').trim().split(/\r?\n/).slice(1).map((l) => l.split(','));
      const ts = rows.map((r) => toMs(r[0]));
      const values = rows.map((r) => Number(r[1]));
      const counts = new Map();
      for (let i = 1; i < Math.min(200, ts.length); i++) counts.set(ts[i] - ts[i - 1], (counts.get(ts[i] - ts[i - 1]) || 0) + 1);
      const stepMs = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const idx = new Map(ts.map((t, i) => [t, i]));
      const windows = (labels[key] || []).map(([a, b]) => [idx.get(toMs(a)), idx.get(toMs(b))]);
      out.push({ key, cat, file: f, rawTs: rows.map((r) => r[0]), ts, values, stepMs, windows });
    }
  }
  return out;
}

const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const scaledSigmoid = (p) => (p > 3 ? -1 : 2 * sigmoid(-5 * p) - 1);
const MAX_TP = scaledSigmoid(-1);

/** Per-point sweep scores for one file, as NAB's calcSweepScore. Returns rows to pool. */
function sweepRows(file, scores, w, fileNo, out) {
  const n = scores.length;
  const prob = Math.min(Math.floor(0.15 * n), 0.15 * 5000);
  const inWin = new Int32Array(n).fill(-1);
  file.windows.forEach(([a, b], k) => { for (let i = a; i <= b; i++) inWin[i] = k; });
  let prevRight = null, prevWidth = null;
  for (let i = 0; i < n; i++) {
    const k = inWin[i];
    let s;
    if (k >= 0) {
      const [a, b] = file.windows[k];
      const width = b - a + 1;
      s = scaledSigmoid(-(b - i + 1) / width) * w.tp / MAX_TP;
      if (i === b) { prevRight = b; prevWidth = width; }
    } else {
      s = (prevRight === null ? -1 : scaledSigmoid(Math.abs(prevRight - i) / (prevWidth - 1))) * w.fp;
    }
    if (i >= prob) out.push({ a: scores[i], s, win: k >= 0 ? fileNo * 1000 + k : -1 });
  }
}

/**
 * Score a corpus for one profile with one threshold optimised over all files (as NAB does).
 * results: [{ file, scores }]. Returns { score (normalised 0..100), threshold, raw }.
 */
export function scoreCorpus(results, profile = 'standard') {
  const w = PROFILES[profile];
  const rows = [];
  let nWin = 0;
  const winIds = new Set();
  results.forEach(({ file, scores }, fileNo) => {
    sweepRows(file, scores, w, fileNo, rows);
    nWin += file.windows.length;
  });
  for (const r of rows) if (r.win >= 0) winIds.add(r.win);
  rows.sort((x, y) => y.a - x.a);
  // windows that start inside the probationary period still count when scored rows fall inside
  const best = new Map();
  let fpSum = 0, total = -w.fn * winIds.size;
  let bestScore = total, bestThr = 1.1;
  let i = 0;
  while (i < rows.length) {
    const a = rows[i].a;
    for (; i < rows.length && rows[i].a === a; i++) {
      const r = rows[i];
      if (r.win < 0) { fpSum += r.s; total += r.s; }
      else {
        const prev = best.has(r.win) ? best.get(r.win) : -w.fn;
        if (r.s > prev) { total += r.s - prev; best.set(r.win, r.s); }
      }
    }
    if (total > bestScore) { bestScore = total; bestThr = a; }
  }
  const base = -w.fn * nWin;
  const perfect = nWin * w.tp;
  return { score: (100 * (bestScore - base)) / (perfect - base), threshold: bestThr, raw: bestScore };
}

/** Score at a fixed threshold (to evaluate a held-out half with the threshold from the other half). */
export function scoreAtThreshold(results, profile, thr) {
  const w = PROFILES[profile];
  const rows = [];
  let nWin = 0;
  results.forEach(({ file, scores }, fileNo) => { sweepRows(file, scores, w, fileNo, rows); nWin += file.windows.length; });
  const best = new Map();
  let total = 0;
  const winIds = new Set(rows.filter((r) => r.win >= 0).map((r) => r.win));
  total = -w.fn * winIds.size;
  for (const r of rows) {
    if (r.a < thr) continue;
    if (r.win < 0) total += r.s;
    else {
      const prev = best.has(r.win) ? best.get(r.win) : -w.fn;
      if (r.s > prev) { total += r.s - prev; best.set(r.win, r.s); }
    }
  }
  const base = -w.fn * nWin;
  return (100 * (total - base)) / (nWin * w.tp - base);
}
