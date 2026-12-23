#!/usr/bin/env node
// Tune streaming-detector settings on half of NAB, check them on the other half.
//   node scripts/nab-tune.js NAB            -> grid search on split A, report A, B and full corpus
// Split: files sorted by name within each category, alternating A/B, so both halves have every
// kind of data. Settings are chosen on A only; B is never looked at during the search.
import { loadCorpus, scoreCorpus, scoreAtThreshold } from './nab-lib.js';
import { StreamDetector } from '../src/stream.js';

export function split(corpus) {
  const A = [], B = [];
  const byCat = {};
  for (const f of corpus) (byCat[f.cat] ||= []).push(f);
  let flip = 0;
  for (const cat of Object.keys(byCat).sort()) for (const f of byCat[cat]) (flip++ % 2 ? B : A).push(f);
  return { A, B };
}

export function run(files, opts) {
  return files.map((file) => {
    const warmup = Math.floor(Math.min(0.15 * file.values.length, 750));
    const d = new StreamDetector({ warmup, stepMs: file.stepMs, ...opts });
    return { file, scores: file.values.map((v) => d.update(v).score) };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const corpus = loadCorpus(process.argv[2] || 'NAB');
  const { A, B } = split(corpus);
  const opts = process.argv[3] ? JSON.parse(process.argv[3]) : {};
  const t0 = Date.now();
  const rA = run(A, opts), rB = run(B, opts);
  const all = [...rA, ...rB];
  const line = {};
  for (const p of ['standard', 'reward_low_FP_rate', 'reward_low_FN_rate']) {
    const a = scoreCorpus(rA, p);
    line[p] = { A: +a.score.toFixed(2), B_thrA: +scoreAtThreshold(rB, p, a.threshold).toFixed(2), B: +scoreCorpus(rB, p).score.toFixed(2), full: +scoreCorpus(all, p).score.toFixed(2) };
  }
  console.log(JSON.stringify(opts), (Date.now() - t0) / 1000 + 's');
  console.log(JSON.stringify(line));
}
