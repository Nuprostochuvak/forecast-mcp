#!/usr/bin/env node
// Daily live run on public U.S. electricity demand (EIA API):
//   1. for each region, load the last 60 days of hourly demand and forecast the next 48 hours;
//   2. keep every forecast, and once the actuals arrive score its first 24 hours, next to EIA's own
//      day-ahead forecast (type DF) for the same hours, so accuracy is tracked out of sample;
//   2b. with hourly temperature (Open-Meteo, no key) a second model, demand ~ hour-of-week + heating /
//      cooling + holidays, is fitted on a year of data; both models are checked on the same last 14
//      days and the more accurate one is published (both are kept and scored live);
//   3. write a report: index.html + one SVG chart and one markdown file per region.
// Env: EIA_API_KEY (required), FORECAST_EIA_REGIONS (default US48,CAL,TEX,NY,FLA),
//      FORECAST_OUT (report dir, default ./out), FORECAST_STATE (saved forecasts, default ./state)
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fetchEia } from '../src/eia.js';
import { toSeries } from '../src/series.js';
import { analyze, publicView } from '../src/analyze.js';
import { svgChart, markdown } from '../src/report.js';
import { forecast } from '../src/backtest.js';
import { fetchRegionWeather } from '../src/weather.js';
import { fitWeatherModel, backtestWeather, REGION_TZ } from '../src/weather-model.js';

const REGIONS = (process.env.FORECAST_EIA_REGIONS || 'US48,CAL,TEX,NY,FLA').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const OUT = process.env.FORECAST_OUT || 'out';
const STATE = process.env.FORECAST_STATE || 'state';
const H = 48, SCORE_H = 24, KEEP = 60;
const NAMES = { US48: 'Lower 48 states', CAL: 'California', TEX: 'Texas', NY: 'New York', FLA: 'Florida', MIDA: 'Mid-Atlantic', MIDW: 'Midwest', NE: 'New England', NW: 'Northwest', SE: 'Southeast', SW: 'Southwest', CAR: 'Carolinas', CENT: 'Central', TEN: 'Tennessee' };

const writeAtomic = (p, s) => { writeFileSync(p + '.tmp', s); renameSync(p + '.tmp', p); };
const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
const mape = (pairs) => (pairs.length ? (100 * pairs.reduce((s, [a, f]) => s + Math.abs(a - f) / Math.abs(a), 0)) / pairs.length : null);
const fmt = (x, d = 1) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(d));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const mapeOf = (pct) => (pct.length ? pct.reduce((a, b) => a + b, 0) / pct.length : null);

export async function runRegion(region, now = Date.now(), fetchImpl = fetch) {
  const yearRows = await fetchEia({ respondent: region, type: 'D', startMs: now - 365 * 864e5, endMs: now, fetchImpl });
  if (yearRows.length < 24 * 21) throw new Error(`${region}: only ${yearRows.length} hours of data`);
  const full = toSeries({ rows: yearRows });
  const rows = yearRows.filter((r) => r.t > now - 60 * 864e5);
  const series = toSeries({ rows });
  const result = analyze(series, { horizon: H });
  const baseModel = result.forecast.model, m = result.forecast.season_length;
  const issued = series.t[series.t.length - 1];
  const futureTs = Array.from({ length: H }, (_, k) => issued + (k + 1) * 36e5);
  const baseF = result.forecast.forecast.map((r) => r.forecast);

  // history-only model, same 14 day-ahead checks the weather model gets
  const pctB = [];
  for (let k = 14; k >= 1; k--) {
    const o = full.y.length - k * 24;
    if (o < 24 * 30) continue;
    const f = forecast(full.y.slice(Math.max(0, o - 60 * 24), o), { m, horizon: 24, folds: 2, model: baseModel });
    f.point.forEach((v, j) => pctB.push((100 * Math.abs(full.y[o + j] - v)) / Math.abs(full.y[o + j])));
  }
  const base = { model: baseModel, mape14: mapeOf(pctB) };

  // weather model (skipped, not fatal, if the weather API is unavailable)
  let weather = null;
  try {
    const wx = await fetchRegionWeather(region, { startMs: full.t[0] - 864e5, forecastDays: 3, fetchImpl });
    const temps = wx.temp;
    // raw inputs for offline model work (FORECAST_DUMP=1): demand, EIA day-ahead not included
    if (process.env.FORECAST_DUMP) writeAtomic(join(OUT, `data-${region}.json`), JSON.stringify({ region, t: full.t, y: full.y, wx: [...wx.temp.keys()].map((t) => [t, wx.temp.get(t), wx.rad.get(t) ?? null]) }));
    const tz = REGION_TZ[region];
    const bt = backtestWeather(full.t, full.y, temps, { tz, days: 14, h: 24 });
    const wm = fitWeatherModel(full.t, full.y, temps, { tz });
    const fw = wm.predict(futureTs);
    if (fw.every(Number.isFinite)) weather = { mape14: bt.mape, q80: bt.q80, q95: bt.q95, f: fw, coef: wm.coef, phi: wm.phi, perDeg: wm.sensitivity(futureTs.slice(0, 24)) };
  } catch (e) { console.error(`${region}: weather model skipped: ${e.message}`); }

  const useWeather = weather && base.mape14 != null && weather.mape14 < base.mape14;
  if (useWeather) {
    // publish the weather forecast; intervals from its own day-ahead errors over the last 14 days
    const lo = (q) => weather.f.map((v) => v * (1 - q / 100)), hi = (q) => weather.f.map((v) => v * (1 + q / 100));
    result.forecast.model = 'weather_regression';
    result.forecast._point = weather.f;
    result.forecast._intervals = [{ level: 80, lower: lo(weather.q80), upper: hi(weather.q80) }, { level: 95, lower: lo(weather.q95), upper: hi(weather.q95) }];
    result.forecast.forecast = futureTs.map((t, k) => ({ step: k + 1, time: new Date(t).toISOString(), forecast: +weather.f[k].toFixed(1),
      lo80: +lo(weather.q80)[k].toFixed(1), hi80: +hi(weather.q80)[k].toFixed(1), lo95: +lo(weather.q95)[k].toFixed(1), hi95: +hi(weather.q95)[k].toFixed(1) }));
  }
  const fc = result.forecast.forecast;

  // keep this forecast (one per issue hour)
  const file = join(STATE, `${region}.json`);
  const saved = readJson(file, []);
  // a rerun in the same hour replaces that hour's forecast (keeps one per issue time, the latest model)
  const same = saved.findIndex((s) => s.issued === issued && !s.score);
  if (same >= 0) saved.splice(same, 1);
  if (!saved.some((s) => s.issued === issued)) {
    saved.push({ issued, model: result.forecast.model, points: fc.map((r, k) => ({ t: Date.parse(r.time), f: r.forecast, lo: r.lo95, hi: r.hi95,
      fb: +baseF[k].toFixed(1), ...(weather ? { fw: +weather.f[k].toFixed(1) } : {}) })) });
  }

  // score saved forecasts whose first 24 hours now have actuals
  const actual = new Map(yearRows.map((r) => [r.t, r.v]));
  const open = saved.filter((s) => !s.score && s.points.slice(0, SCORE_H).every((p) => actual.has(p.t)));
  if (open.length) {
    const from = Math.min(...open.map((s) => s.points[0].t)), to = Math.max(...open.map((s) => s.points[SCORE_H - 1].t));
    const df = new Map((await fetchEia({ respondent: region, type: 'DF', startMs: from, endMs: to, fetchImpl }).catch(() => [])).map((r) => [r.t, r.v]));
    for (const s of open) {
      const pts = s.points.slice(0, SCORE_H);
      const ours = pts.map((p) => [actual.get(p.t), p.f]);
      const both = pts.filter((p) => df.has(p.t));
      s.score = {
        mape: mape(ours),
        mape_base: mape(pts.filter((p) => p.fb != null).map((p) => [actual.get(p.t), p.fb])),
        mape_weather: pts.every((p) => p.fw != null) ? mape(pts.map((p) => [actual.get(p.t), p.fw])) : null,
        coverage95: (100 * pts.filter((p) => actual.get(p.t) >= p.lo && actual.get(p.t) <= p.hi).length) / pts.length,
        // same hours only, so the two numbers compare like with like
        mape_same_hours: mape(both.map((p) => [actual.get(p.t), p.f])),
        eia_mape: both.length >= SCORE_H / 2 ? mape(both.map((p) => [actual.get(p.t), df.get(p.t)])) : null,
      };
    }
  }
  const kept = saved.slice(-KEEP);
  writeAtomic(file, JSON.stringify(kept));

  const scored = kept.filter((s) => s.score).slice(-14);
  const avg = (k) => { const v = scored.map((s) => s.score[k]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const recentAnoms = (result.anomalies.episodes || []).filter((e) => Date.parse(e.end || e.start) > now - 7 * 864e5);
  const peak = fc.slice(0, 24).reduce((b, r) => (r.forecast > b.forecast ? r : b), fc[0]);

  writeAtomic(join(OUT, `${region}.svg`), svgChart(series, result));
  writeAtomic(join(OUT, `${region}.md`), markdown(publicView(result), { title: `Electricity demand, ${NAMES[region] || region} (EIA ${region}), MWh` }));
  return {
    region, name: NAMES[region] || region, last: new Date(issued).toISOString(), model: result.forecast.model,
    season: result.forecast.season_length, backtest_smape: result.forecast.accuracy?.smape,
    peak: peak && { time: peak.time, mwh: peak.forecast },
    backtest14: { history_only: base.mape14, with_temperature: weather?.mape14 ?? null, published: useWeather ? 'with_temperature' : 'history_only' },
    mw_per_degC_warmer: weather?.perDeg != null ? Math.round(weather.perDeg) : null,
    live: { n: scored.length, mape: avg('mape'), mape_base: avg('mape_base'), mape_weather: avg('mape_weather'), mape_same_hours: avg('mape_same_hours'), eia_mape: avg('eia_mape'), coverage95: avg('coverage95') },
    anomalies_7d: recentAnoms.length,
  };
}

export function html(rows, errors, now) {
  const tr = rows.map((r) => `<tr><td><a href="${r.region}.md">${esc(r.name)}</a><br><small>${r.region}</small></td>
<td>${esc(r.model)}</td><td>${fmt(r.backtest14.history_only)}%</td><td>${r.backtest14.with_temperature != null ? fmt(r.backtest14.with_temperature) + '%' : '–'}</td>
<td>${r.live.n ? `${fmt(r.live.mape)}% <small>(${r.live.n})</small>` : '<small>collecting</small>'}</td>
<td>${r.live.eia_mape != null ? `${fmt(r.live.mape_same_hours)}% vs ${fmt(r.live.eia_mape)}%` : '–'}</td>
<td>${r.live.n ? fmt(r.live.coverage95, 0) + '%' : '–'}</td>
<td>${r.peak ? `${Math.round(r.peak.mwh).toLocaleString('en-US')} MWh<br><small>${esc(r.peak.time.slice(0, 16).replace('T', ' '))} UTC</small>` : '–'}</td>
<td>${r.anomalies_7d}</td></tr>`).join('\n');
  const charts = rows.map((r) => `<figure><figcaption>${esc(r.name)}: last weeks and next ${H} h (80% / 95% intervals)</figcaption><img src="${r.region}.svg" alt="${esc(r.name)} demand forecast" loading="lazy"></figure>`).join('\n');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Live electricity demand forecast · forecast-mcp</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:1000px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{padding:.5rem;border-bottom:1px solid #ddd;text-align:left;vertical-align:top}th{font-size:13px;color:#555}small{color:#666}img{width:100%;border:1px solid #eee}figure{margin:2rem 0}a{color:#0b5cad}.err{color:#a00}</style></head><body>
<h1>Live electricity demand forecast</h1>
<p>Hourly U.S. grid demand from the <a href="https://www.eia.gov/opendata/">EIA API</a>, forecast every day by
<a href="https://github.com/Nuprostochuvak/forecast-mcp">forecast-mcp</a> (zero-dependency, explainable models). Every forecast is kept and,
once the actual demand arrives, its first 24 hours are scored, out of sample, next to EIA's own day-ahead forecast for the same hours.
Two models compete in each region: one that sees only past demand, and one that adds hourly temperature (Open-Meteo) and holidays; the one with the lower
day-ahead error over the last 14 days is published. The 14-day check of the temperature model uses observed temperatures, so it is optimistic; the live score uses real forecasts.</p>
<table><thead><tr><th>Region</th><th>Published model</th><th>Day-ahead MAPE, last 14 days:<br>history only</th><th>with temperature</th><th>Live MAPE, 24 h<br><small>(forecasts scored)</small></th><th>Same hours: ours vs EIA day-ahead</th><th>95% interval coverage</th><th>Next 24 h peak</th><th>Anomalies, 7 days</th></tr></thead>
<tbody>${tr}</tbody></table>
${errors.length ? `<p class="err">${errors.map(esc).join('<br>')}</p>` : ''}
<p><small>Updated ${esc(new Date(now).toISOString().slice(0, 16).replace('T', ' '))} UTC. MAPE = mean absolute percentage error, averaged over the last 14 scored forecasts. EIA day-ahead forecasts are issued by grid operators the day before, so horizons are similar but not identical.</small></p>
${charts}</body></html>`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync(OUT, { recursive: true }); mkdirSync(STATE, { recursive: true });
  const now = Date.now(), rows = [], errors = [];
  for (const r of REGIONS) {
    try { rows.push(await runRegion(r, now)); console.log(`${r}: ok`); }
    catch (e) { errors.push(`${r}: ${e.message}`); console.error(`${r}: ${e.message}`); }
  }
  writeAtomic(join(OUT, 'index.html'), html(rows, errors, now));
  writeAtomic(join(OUT, 'summary.json'), JSON.stringify({ updated: new Date(now).toISOString(), regions: rows, errors }, null, 2));
  if (!rows.length) process.exit(1);
}
