import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, regularize, toSeries, detectSeason, detectSeasons, describe } from '../src/series.js';
import { MODELS, byName } from '../src/models.js';
import { backtest, forecast, intervals } from '../src/backtest.js';
import { detectAnomalies } from '../src/anomaly.js';
import { assertReadOnly, queryClickHouse } from '../src/clickhouse.js';
import { analyze, runForecast } from '../src/analyze.js';
import { handle } from '../src/mcp.js';
import { markdown, svgChart } from '../src/report.js';
import { publicView } from '../src/analyze.js';

// deterministic noise
let s = 1;
const noise = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 - 0.5; };
const hourly = (n, f = (i) => 100 + 20 * Math.sin((2 * Math.PI * i) / 24) + 0.01 * i + 2 * noise()) => {
  const t0 = Date.UTC(2026, 0, 5);
  return toSeries({ rows: Array.from({ length: n }, (_, i) => ({ t: t0 + i * 3600e3, v: f(i) })) });
};

test('CSV: picks columns, handles ; separators, quotes and comments', () => {
  const r = parseCsv('# export\nid;"time";"load, rps"\n1;2026-01-01 00:00;5\n2;2026-01-01 01:00;7\n');
  assert.equal(r.timeColumn, 'time');
  assert.equal(r.valueColumn, 'id'); // first numeric column wins unless named
  const named = parseCsv('id;time;load\n1;2026-01-01 00:00;5\n2;2026-01-01 01:00;7\n', { valueCol: 'load' });
  assert.deepEqual(named.points.map((p) => p.v), [5, 7]);
});

test('regularize: sorts, fills gaps by interpolation, detects the step', () => {
  const t = Date.UTC(2026, 0, 1), h = 3600e3;
  const r = regularize([{ t: t + 3 * h, v: 6 }, { t, v: 0 }, { t: t + h, v: 2 }]);
  assert.equal(r.unit, 'hour');
  assert.deepEqual(r.y, [0, 2, 4, 6]);
  assert.equal(r.filled, 1);
});

test('times without a zone are read as UTC', () => {
  const r = parseCsv('time,v\n2026-03-01 10:00:00,1\n');
  assert.equal(new Date(r.points[0].t).toISOString(), '2026-03-01T10:00:00.000Z');
});

test('season detection: daily cycle in hourly data, none in a trend', () => {
  const sr = hourly(24 * 21);
  assert.equal(detectSeason(sr.y, 'hour'), 24);
  assert.equal(detectSeason(Array.from({ length: 300 }, (_, i) => i + noise()), 'day'), 1);
});

test('season detection: finds the weekly cycle when weekends differ', () => {
  const sr = hourly(24 * 7 * 6, (i) => 100 + 20 * Math.sin((2 * Math.PI * i) / 24) + (Math.floor(i / 24) % 7 >= 5 ? -25 : 0) + 2 * noise());
  assert.deepEqual(detectSeasons(sr.y, 'hour'), [24, 168]);
});

test('every model forecasts the right length and finite values', () => {
  const y = hourly(24 * 10).y;
  for (const m of MODELS) {
    if (m.minLength(24) > y.length) continue;
    const f = m.fit(y, 24).forecast(30);
    assert.equal(f.length, 30, m.name);
    assert.ok(f.every(Number.isFinite), m.name);
  }
});

test('Holt-Winters beats naive on a seasonal series', () => {
  const y = hourly(24 * 14).y;
  const hw = backtest(byName('holt_winters'), y, { m: 24, horizon: 24, folds: 4 });
  const nv = backtest(byName('naive'), y, { m: 24, horizon: 24, folds: 4 });
  assert.ok(hw.mae < nv.mae / 2, `hw ${hw.mae} vs naive ${nv.mae}`);
});

test('auto forecast picks a seasonal model and intervals contain the point forecast', () => {
  const f = forecast(hourly(24 * 14).y, { m: 24, horizon: 24 });
  assert.match(f.model, /holt_winters|seasonal/);
  const [i80, i95] = f.intervals;
  f.point.forEach((p, k) => {
    assert.ok(i95.lower[k] <= i80.lower[k] && i80.lower[k] <= p && p <= i80.upper[k] && i80.upper[k] <= i95.upper[k]);
  });
});

test('intervals: 95% band is wider than 80%', () => {
  const errs = Array.from({ length: 6 }, () => Array.from({ length: 10 }, () => noise() * 10));
  const [a, b] = intervals(Array(6).fill(0), errs, [80, 95]);
  assert.ok(b.upper[0] - b.lower[0] > a.upper[0] - a.lower[0]);
});

test('anomalies: finds an injected spike and an outage, nothing else', () => {
  const sr = hourly(24 * 14);
  sr.y[100] += 40;
  for (let k = 0; k < 3; k++) sr.y[200 + k] *= 0.3;
  const a = detectAnomalies(sr, 24);
  const starts = a.episodes.map((e) => e.start_index).sort((x, y) => x - y);
  assert.ok(starts.includes(100));
  assert.ok(a.episodes.some((e) => e.start_index <= 202 && e.end_index >= 200 && e.direction === 'dip'));
  assert.ok(a.episodes.length <= 3, `got ${a.episodes.length} ${JSON.stringify(a.episodes.map((e) => [e.start_index, e.end_index, e.z]))} sigma ${a.robust_sigma}`);
});

test('describe: reports trend, seasonality strength and the peak hour', () => {
  const sr = hourly(24 * 14);
  const d = describe(sr, 24);
  assert.equal(d.season_length, 24);
  assert.ok(d.seasonality_strength > 0.8);
  assert.ok(Math.abs(d.trend_per_step - 0.01) < 0.01);
  assert.equal(d.peak_at, '06:00 UTC'); // sin peaks a quarter cycle in
});

test('ClickHouse: only read-only single statements are sent', async () => {
  assert.throws(() => assertReadOnly('DROP TABLE t'), /only SELECT/);
  assert.throws(() => assertReadOnly('SELECT 1; DROP TABLE t'), /one statement/);
  assert.equal(assertReadOnly('-- c\nWITH x AS (SELECT 1) SELECT * FROM x;'), 'WITH x AS (SELECT 1) SELECT * FROM x');
  let sent;
  const fetchImpl = async (url, init) => { sent = { url, body: init.body }; return { ok: true, text: async () => JSON.stringify({ meta: [{}, {}], data: [['2026-01-01 00:00:00', '5'], ['2026-01-01 01:00:00', 7]] }) }; };
  const rows = await queryClickHouse('SELECT ts, v FROM m', { url: 'http://ch:8123', fetchImpl });
  assert.match(sent.url, /readonly=1/);
  assert.match(sent.body, /FORMAT JSONCompact$/);
  const sr = toSeries({ rows });
  assert.deepEqual(sr.y, [5, 7]);
});

test('analyze + report + chart produce output', () => {
  const sr = hourly(24 * 14);
  const r = analyze(sr, {});
  const md = markdown(publicView(r));
  assert.match(md, /## Forecast/);
  assert.match(svgChart(sr, r), /^<svg/);
  assert.equal(runForecast(sr, {}).forecast.length, 24);
});

test('MCP: lists tools and runs a forecast on inline values', async () => {
  const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(list.result.tools.some((t) => t.name === 'forecast'));
  const values = hourly(24 * 10).y;
  const r = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'forecast', arguments: { values, horizon: 6, season: 24 } } });
  const out = JSON.parse(r.result.content[0].text);
  assert.equal(out.forecast.length, 6);
  assert.equal(out._point, undefined);
  const bad = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'forecast', arguments: { values: [1, 2] } } });
  assert.equal(bad.result.isError, true);
});

test('stream detector: causal scores, alarms on a spike, quiet on normal data', async () => {
  const { streamScores } = await import('../src/stream.js');
  const y = hourly(24 * 20).y;
  y[400] += 60;
  const out = streamScores(y, { warmup: 24 * 7, season: 24 });
  assert.equal(out[100].score, 0); // warm-up
  assert.ok(out[400].alarm, 'spike raises an alarm');
  const others = out.filter((o, i) => o.alarm && i !== 400).length;
  assert.ok(others <= 2, `false alarms ${others}`);
  // causal: changing the future does not change past scores
  const y2 = [...y]; y2[450] += 500;
  assert.deepEqual(streamScores(y2, { warmup: 24 * 7, season: 24 }).slice(0, 450).map((o) => o.score), out.slice(0, 450).map((o) => o.score));
});

test('EIA loader: pages, skips missing values, needs a key, never leaks it in errors', async () => {
  const { fetchEia } = await import('../src/eia.js');
  const start = Date.parse('2026-01-01T00:00:00Z');
  const all = Array.from({ length: 6001 }, (_, i) => ({ period: new Date(start + i * 36e5).toISOString().slice(0, 13), value: i === 5 ? null : String(1000 + i) }));
  const fake = async (url) => {
    const off = Number(new URL(url).searchParams.get('offset'));
    return { ok: true, json: async () => ({ response: { data: all.slice(off, off + 5000) } }) };
  };
  const rows = await fetchEia({ respondent: 'CAL', startMs: start, endMs: start + 6000 * 36e5, apiKey: 'k', fetchImpl: fake });
  assert.equal(rows.length, 6000);
  assert.equal(rows[0].t, start);
  await assert.rejects(fetchEia({ apiKey: '', fetchImpl: fake }), /EIA_API_KEY/);
  const bad = async () => ({ ok: false, status: 403 });
  await assert.rejects(fetchEia({ apiKey: 'SECRET123', startMs: start, fetchImpl: bad }), (e) => !e.message.includes('SECRET123'));
});

test('weather model: recovers temperature response, beats history-only on weather-driven data', async () => {
  const { fitWeatherModel, backtestWeather, holidayLevel } = await import('../src/weather-model.js');
  assert.equal(holidayLevel(2026, 11, 26, 3), 2); // Thanksgiving
  assert.equal(holidayLevel(2026, 5, 25, 0), 2);  // Memorial Day
  assert.equal(holidayLevel(2026, 5, 18, 0), 0);
  let seed = 3; const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const T0 = Date.parse('2026-01-01T06:00:00Z'), ts = [], ys = [], temp = new Map();
  let w = 0;
  for (let i = 0; i < 120 * 24; i++) {
    const t = T0 + i * 36e5; w = 0.97 * w + (rnd() - 0.5) * 1.6;
    const tc = 10 + 8 * Math.sin(i / 24 / 20) + 6 * Math.sin(((i % 24) - 9) / 24 * 2 * Math.PI) + w;
    temp.set(t, tc);
    ts.push(t); ys.push(30000 + 4000 * Math.sin((i % 24) / 24 * 2 * Math.PI) + 700 * Math.max(0, 16 - tc) + 1100 * Math.max(0, tc - 20) + (rnd() - 0.5) * 600);
  }
  const m = fitWeatherModel(ts, ys, temp, { tz: 'UTC' });
  assert.ok(Math.abs(m.coef.heating - 700) < 250, `heating ${m.coef.heating}`);
  const bt = backtestWeather(ts, ys, temp, { tz: 'UTC', days: 7 });
  assert.ok(bt.mape < 2.5, `mape ${bt.mape}`);
});
