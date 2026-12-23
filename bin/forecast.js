#!/usr/bin/env node
// forecast: describe a time series, forecast it with intervals, and flag anomalies.
import { readFileSync, writeFileSync } from 'node:fs';
import { load, analyze, publicView } from '../src/analyze.js';
import { markdown, svgChart } from '../src/report.js';

const HELP = `forecast <file.csv | -> [options]

  --horizon N      steps to forecast (default: one base cycle, e.g. 24 for hourly data)
  --season M       season length (default: detected, e.g. 168 for hourly data with a weekly cycle)
  --model NAME     auto | naive | seasonal_naive | drift | holt_damped | holt_winters | seasonal_trend
  --threshold Z    anomaly threshold in robust sigmas (default 4)
  --clean          replace detected anomalies before fitting the model
  --time COL       time column (default: first date-like column)
  --value COL      value column (default: first numeric column)
  --md FILE        write a markdown report
  --svg FILE       write an SVG chart
  --json           print the full result as JSON
  --clickhouse SQL read the series from ClickHouse (CLICKHOUSE_URL / _USER / _PASSWORD)
  --eia REGION     live hourly U.S. electricity demand from the EIA API (EIA_API_KEY), e.g. US48, CAL, TEX
  --days N         days of EIA history (default 60)
`;

const args = process.argv.slice(2);
if (!args.length || args.includes('-h') || args.includes('--help')) { process.stdout.write(HELP); process.exit(0); }
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const flag = (name) => args.includes(name);
const num = (name) => (opt(name) != null ? Number(opt(name)) : undefined);

try {
  const BOOL = new Set(['--json', '--clean']);
  let file;
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { if (!BOOL.has(args[i])) i++; continue; }
    file = args[i];
  }
  const src = opt('--eia') ? { eia_region: opt('--eia').toUpperCase(), eia_days: num('--days') } : opt('--clickhouse') ? { clickhouse_sql: opt('--clickhouse') }
    : { csv: file === '-' || !file ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8'), timeCol: opt('--time'), valueCol: opt('--value') };
  const series = await load(src);
  const result = analyze(series, { horizon: num('--horizon'), season: num('--season'), model: opt('--model') || 'auto', threshold: num('--threshold'), clean: flag('--clean') });
  if (opt('--svg')) writeFileSync(opt('--svg'), svgChart(series, result));
  const md = markdown(publicView(result), { title: `Forecast: ${opt('--eia') ? 'EIA ' + opt('--eia').toUpperCase() + ' demand' : file || 'clickhouse'}` });
  if (opt('--md')) writeFileSync(opt('--md'), md);
  if (flag('--json')) process.stdout.write(JSON.stringify(publicView(result), null, 2) + '\n');
  else if (!opt('--md')) process.stdout.write(md);
  else {
    const f = result.forecast;
    console.log(`${series.y.length} points · season ${f.season_length} · model ${f.model} · ${f.improvement_vs_baseline_pct ?? 0}% better than baseline · ${result.anomalies.episodes.length} anomaly episode(s)`);
  }
} catch (e) {
  console.error(`forecast: ${e.message}`);
  process.exit(1);
}
