// Compare day-ahead models on data dumped by daily-eia.js (FORECAST_DUMP=1).
//   DATA_DIR=live-out node scripts/eia-eval.js '{"v2":{"anchor":true},"yesterday":{"base":"seasonal_naive","m":24}}' test
// "val" = days 42..15 before the end (for choosing settings), "test" = the last 14 days (for reporting).
import { readFileSync } from 'node:fs';
import { fitWeatherModel, REGION_TZ } from '../src/weather-model.js';
import { forecast } from '../src/backtest.js';
import { toSeries } from '../src/series.js';
const REG = ['US48','CAL','TEX','NY','FLA'];
const variants = JSON.parse(process.argv[2]);
const range = process.argv[3] || 'val'; // val: days 42..15, test: 14..1
const [k0, k1] = range === 'val' ? [42, 15] : [14, 1];
const data = {};
for (const r of REG) {
  const d = JSON.parse(readFileSync(`${process.env.DATA_DIR || 'live-out'}/data-${r}.json`));
  const s = toSeries({ rows: d.t.map((t, i) => ({ t, v: d.y[i] })) });
  data[r] = { t: s.t, y: s.y, temp: new Map(d.wx.map((w) => [w[0], w[1]])), rad: new Map(d.wx.filter((w) => w[2] != null).map((w) => [w[0], w[2]])) };
}
const out = {};
for (const [name, opt] of Object.entries(variants)) {
  const per = {};
  for (const r of REG) {
    const { t, y, temp, rad } = data[r]; const n = y.length; const pct = [];
    for (let k = k0; k >= k1; k--) {
      const o = n - k * 24;
      let f;
      if (opt.base) { f = forecast(y.slice(o - 60 * 24, o), { m: opt.m || 168, horizon: 24, folds: 2, model: opt.base }).point; }
      else {
        const start = opt.window ? Math.max(0, o - opt.window * 24) : 0;
        const m = fitWeatherModel(t.slice(start, o), y.slice(start, o), temp, { tz: REGION_TZ[r], ...opt, radMap: opt.rad ? rad : null });
        f = m.predict(t.slice(o, o + 24));
      }
      f.forEach((v, j) => pct.push(100 * Math.abs(y[o + j] - v) / y[o + j]));
    }
    per[r] = +(pct.reduce((a, b) => a + b, 0) / pct.length).toFixed(2);
  }
  const avg = +(Object.values(per).reduce((a, b) => a + b, 0) / REG.length).toFixed(2);
  console.log(name.padEnd(22), String(avg).padEnd(6), JSON.stringify(per));
}
