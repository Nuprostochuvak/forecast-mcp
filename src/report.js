// Markdown report and an SVG chart (history, forecast, intervals, anomalies). No dependencies.
import { round } from './stats.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function svgChart(series, result, { width = 960, height = 360, history } = {}) {
  const f = result.forecast, y = series.y;
  const keep = history || Math.min(y.length, Math.max(f.horizon * 5, 48));
  const hist = y.slice(-keep), off = y.length - keep;
  const lo95 = f._intervals.at(-1).lower, hi95 = f._intervals.at(-1).upper;
  const lo80 = f._intervals[0].lower, hi80 = f._intervals[0].upper;
  const all = [...hist, ...hi95, ...lo95];
  const min = Math.min(...all), max = Math.max(...all), pad = (max - min) * 0.06 || 1;
  const L = 56, R = 16, T = 20, B = 34, W = width - L - R, H = height - T - B;
  const N = keep + f.horizon;
  const X = (i) => L + (i / (N - 1)) * W, Y = (v) => T + H - ((v - (min - pad)) / (max - min + 2 * pad)) * H;
  const path = (pts) => pts.map(([i, v], k) => `${k ? 'L' : 'M'}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join('');
  const band = (lo, hi) => path(hi.map((v, k) => [keep + k, v])) + path(lo.map((v, k) => [keep + k, v]).reverse()).replace('M', 'L') + 'Z';
  const ticks = Array.from({ length: 5 }, (_, k) => min - pad + ((max - min + 2 * pad) * k) / 4);
  const anom = (result.anomalies?.flagged_indices || []).filter((i) => i >= off).map((i) => `<circle cx="${X(i - off).toFixed(1)}" cy="${Y(y[i]).toFixed(1)}" r="4" fill="#F43F5E"/>`).join('');
  const label = (i) => (series.t ? new Date(series.t[0] + (off + i) * (series.step || 0)).toISOString().slice(0, 16).replace('T', ' ') : `#${off + i}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" font-family="system-ui,sans-serif" font-size="11">
<rect width="100%" height="100%" fill="#ffffff"/>
${ticks.map((v) => `<line x1="${L}" x2="${L + W}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="#E5E7EB"/><text x="${L - 6}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end" fill="#6B7280">${round(v, 1)}</text>`).join('\n')}
<path d="${band(lo95, hi95)}" fill="#6366F1" fill-opacity="0.12"/>
<path d="${band(lo80, hi80)}" fill="#6366F1" fill-opacity="0.22"/>
<path d="${path(hist.map((v, i) => [i, v]))}" fill="none" stroke="#374151" stroke-width="1.3"/>
<path d="${path([[keep - 1, hist.at(-1)], ...f._point.map((v, k) => [keep + k, v])])}" fill="none" stroke="#4F46E5" stroke-width="2"/>
<line x1="${X(keep - 1).toFixed(1)}" x2="${X(keep - 1).toFixed(1)}" y1="${T}" y2="${T + H}" stroke="#9CA3AF" stroke-dasharray="4 4"/>
${anom}
<text x="${L}" y="${height - 10}" fill="#6B7280">${esc(label(0))}</text>
<text x="${X(keep - 1).toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="#6B7280">now</text>
<text x="${L + W}" y="${height - 10}" text-anchor="end" fill="#6B7280">+${f.horizon} steps</text>
<text x="${L}" y="12" fill="#111827" font-weight="600">${esc(`${f.model} · history, forecast, 80/95% intervals${anom ? ' · anomalies' : ''}`)}</text>
</svg>
`;
}

export function markdown(result, { title = 'Forecast report' } = {}) {
  const s = result.summary, f = result.forecast, a = result.anomalies;
  const lines = [`# ${title}`, ''];
  lines.push('## Series', '', '| | |', '|---|---|');
  for (const [k, v] of Object.entries(s)) if (v != null) lines.push(`| ${k.replace(/_/g, ' ')} | ${v} |`);
  lines.push('', '## Forecast', '');
  lines.push(`Model **${f.model}** (season ${f.season_length}, horizon ${f.horizon}), chosen by rolling-origin backtest.`);
  if (f.improvement_vs_baseline_pct != null) lines.push(`Backtest MAE ${f.accuracy.mae} vs ${f.baseline.model} ${f.baseline.mae}: ${f.improvement_vs_baseline_pct}% lower error.`);
  lines.push('', '| model | MAE | RMSE | sMAPE % | MASE |', '|---|---|---|---|---|');
  for (const r of f.models_compared) lines.push(`| ${r.model === f.model ? `**${r.model}**` : r.model} | ${r.mae} | ${r.rmse} | ${r.smape} | ${r.mase} |`);
  const lv = Object.keys(f.forecast[0]).filter((k) => /^lo\d+/.test(k)).map((k) => k.slice(2));
  lines.push('', `| step | time | forecast | ${lv.map((l) => `${l}% interval`).join(' | ')} |`, `|---|---|---|${lv.map(() => '---').join('|')}|`);
  for (const r of f.forecast) lines.push(`| ${r.step} | ${r.time ?? ''} | ${r.forecast} | ${lv.map((l) => `${r[`lo${l}`]} … ${r[`hi${l}`]}`).join(' | ')} |`);
  lines.push('', '## Anomalies', '');
  if (!a.episodes.length) lines.push(`None above ${a.threshold} robust sigma.`);
  else {
    lines.push(`${a.episodes.length} episode(s) above ${a.threshold} robust sigma (σ = ${a.robust_sigma}).`, '', '| when | kind | length | value | expected | z |', '|---|---|---|---|---|---|');
    for (const e of a.episodes) lines.push(`| ${e.start ?? `#${e.start_index}`} | ${e.direction} | ${e.length} | ${e.peak_value} | ${e.expected} | ${e.z} |`);
  }
  return lines.join('\n') + '\n';
}
