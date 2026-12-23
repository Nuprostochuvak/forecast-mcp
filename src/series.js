// Load a time series (CSV text, values array, or rows), regularise it and describe it.
import { acf, mad, mean, median, movingMedian, round, std, theilSen, variance } from './stats.js';

const UNITS = [
  { name: 'minute', ms: 60e3, seasons: [60, 1440] },
  { name: '5min', ms: 300e3, seasons: [288, 12] },
  { name: '15min', ms: 900e3, seasons: [96, 4] },
  { name: 'hour', ms: 3600e3, seasons: [24, 168] },
  { name: 'day', ms: 86400e3, seasons: [7, 365] },
  { name: 'week', ms: 7 * 86400e3, seasons: [52] },
  { name: 'month', ms: 30.44 * 86400e3, seasons: [12] },
];

const isNum = (s) => s !== '' && s != null && Number.isFinite(Number(s));
const toTime = (s) => {
  if (s == null || s === '') return NaN;
  if (isNum(s)) { const v = Number(s); return v > 1e11 ? v : v * 1000; } // epoch ms or s
  let str = String(s).trim().replace(' ', 'T');
  // a date-time with no zone is read as UTC, so results don't depend on the machine's time zone
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(str)) str += 'Z';
  return Date.parse(str);
};

function splitLine(line, sep) {
  const out = []; let cur = '', q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === sep && !q) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

/** Parse CSV text into [{t, v}]. Picks the first date-like column and the first (or named) numeric column. */
export function parseCsv(text, { timeCol, valueCol } = {}) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
  if (lines.length < 2) throw new Error('CSV needs a header and at least one row');
  const sep = [',', ';', '\t'].map((s) => [s, lines[0].split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  const head = splitLine(lines[0], sep);
  const rows = lines.slice(1).map((l) => splitLine(l, sep));
  const pick = (want, test) => {
    if (want != null) { const i = head.indexOf(want); if (i < 0) throw new Error(`column ${want} not found (have: ${head.join(', ')})`); return i; }
    return head.findIndex((_, i) => rows.slice(0, 20).every((r) => test(r[i])));
  };
  const ti = pick(timeCol, (s) => !isNum(s) && Number.isFinite(toTime(s)));
  const vi = valueCol != null ? pick(valueCol) : head.findIndex((_, i) => i !== ti && rows.slice(0, 20).every((r) => isNum(r[i]) || r[i] === ''));
  if (vi < 0) throw new Error('no numeric value column found');
  const pts = rows.map((r) => ({ t: ti >= 0 ? toTime(r[ti]) : NaN, v: r[vi] === '' ? NaN : Number(r[vi]) }));
  return { points: pts, timeColumn: ti >= 0 ? head[ti] : null, valueColumn: head[vi] };
}

/**
 * Sort, de-duplicate and put points on a regular grid. Gaps are filled by linear interpolation.
 * Returns { t: number[] (ms), y: number[], step, unit, filled }.
 */
export function regularize(points) {
  const hasTime = points.every((p) => Number.isFinite(p.t));
  if (!hasTime) {
    const y = points.map((p) => p.v);
    return { t: null, ...interpolate(y), step: null, unit: null };
  }
  const byT = new Map();
  for (const p of points) byT.set(p.t, Number.isFinite(p.v) ? p.v : byT.get(p.t) ?? NaN);
  const sorted = [...byT.entries()].sort((a, b) => a[0] - b[0]);
  const diffs = sorted.slice(1).map((p, i) => p[0] - sorted[i][0]);
  // most common spacing (ties: the smaller one), so a few gaps don't distort the step
  const counts = new Map();
  for (const d of diffs) counts.set(d, (counts.get(d) || 0) + 1);
  const step = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  const unit = UNITS.reduce((best, u) => (Math.abs(Math.log(u.ms / step)) < Math.abs(Math.log(best.ms / step)) ? u : best));
  const isMonth = unit.name === 'month';
  const t = [], raw = [];
  let gaps = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i) {
      const missing = isMonth ? 0 : Math.round((sorted[i][0] - sorted[i - 1][0]) / step) - 1;
      for (let k = 1; k <= missing && missing < 10000; k++) { t.push(sorted[i - 1][0] + k * step); raw.push(NaN); gaps++; }
    }
    t.push(sorted[i][0]); raw.push(sorted[i][1]);
  }
  const { y, filled } = interpolate(raw);
  return { t, y, step, unit: unit.name, filled, gaps };
}

function interpolate(raw) {
  const y = [...raw];
  let filled = 0;
  const known = y.map((v, i) => (Number.isFinite(v) ? i : -1)).filter((i) => i >= 0);
  if (!known.length) throw new Error('no numeric values');
  for (let i = 0; i < y.length; i++) {
    if (Number.isFinite(y[i])) continue;
    const prev = known.filter((k) => k < i).pop(), next = known.find((k) => k > i);
    y[i] = prev == null ? y[next] : next == null ? y[prev] : y[prev] + ((y[next] - y[prev]) * (i - prev)) / (next - prev);
    filled++;
  }
  return { y, filled };
}

/** Choose the season length: from the time unit's natural cycles, confirmed by autocorrelation. */
function seasonInfo(y, unit, step) {
  const cands = new Set(UNITS.find((u) => u.name === unit)?.seasons || []);
  // a day in steps, for any sub-daily spacing (30 min -> 48), from the actual step
  if (step && step < 86400e3 && Number.isInteger(86400e3 / step)) cands.add(86400e3 / step);
  for (const m of [4, 7, 12, 24, 48, 52, 96, 168, 288]) cands.add(m);
  let best = { m: 1, acf: 0 };
  for (const m of cands) {
    if (m < 2 || y.length < 3 * m) continue;
    const r = acf(detrend(y, m), m);
    if (r > best.acf + 0.05) best = { m, acf: r };
  }
  if (best.acf < 0.3) return { m: 1, base: null };
  // A longer cycle made of whole base cycles (hour-of-week = 7 days of 24 h) shows up in the
  // per-cycle averages, not in the raw autocorrelation, so test it there.
  const m1 = best.m;
  for (const k of [7, 4, 12, 52]) {
    const m2 = m1 * k;
    if (y.length < 4 * m2) continue;
    const blocks = [];
    for (let i = 0; i + m1 <= y.length; i += m1) blocks.push(mean(y.slice(i, i + m1)));
    if (blocks.length < 3 * k) continue;
    if (acf(detrend(blocks, k), k) >= 0.3) return { m: m2, base: m1 };
  }
  return { m: m1, base: null };
}

export const detectSeason = (y, unit, step) => seasonInfo(y, unit, step).m;

/** All cycles found: the base one and, if present, the longer one it repeats inside. */
export function detectSeasons(y, unit, step) {
  const { m, base } = seasonInfo(y, unit, step);
  return base ? [base, m] : [m];
}

function detrend(y, m) {
  const tr = movingMedian(y, Math.max(3, m | 1));
  const d = y.map((v, i) => v - tr[i]);
  // clip outliers so a few outages or spikes don't hide the cycle
  const md = median(d), s = mad(d) || 1;
  return d.map((v) => Math.max(md - 3 * s, Math.min(md + 3 * s, v)));
}

/** Robust decomposition: trend (moving median), seasonal profile (median per phase), remainder. */
export function decompose(y, m) {
  // two full cycles per window: a short outage moves the median less than with one cycle
  const trend = movingMedian(y, m > 1 ? 2 * m + 1 : 7);
  const de = y.map((v, i) => v - trend[i]);
  const prof = m > 1 ? Array.from({ length: m }, (_, p) => median(de.filter((_, i) => i % m === p))) : [0];
  const seasonal = y.map((_, i) => (m > 1 ? prof[i % m] : 0));
  const remainder = y.map((v, i) => v - trend[i] - seasonal[i]);
  return { trend, seasonal, remainder, profile: prof };
}

export function describe(series, m) {
  const { y, t, unit, filled = 0 } = series;
  const dec = decompose(y, m);
  // robust variances (MAD^2) so a few outages don't swamp the strength measures
  const rv = (a) => mad(a) ** 2;
  const vr = rv(dec.remainder), vsr = rv(y.map((v, i) => v - dec.trend[i]));
  const vtr = rv(y.map((v, i) => v - dec.seasonal[i]));
  const phaseLabel = (p) => {
    if (!t || !series.step || m <= 1) return null;
    const d = new Date(t[0] + p * series.step);
    const day = d.toUTCString().slice(0, 3), hh = d.toISOString().slice(11, 16);
    if (series.step < 86400e3) return m * series.step >= 7 * 86400e3 ? `${day} ${hh} UTC` : `${hh} UTC`;
    return m === 7 ? day : `phase ${p}`;
  };
  const peak = m > 1 ? dec.profile.indexOf(Math.max(...dec.profile)) : null;
  const trough = m > 1 ? dec.profile.indexOf(Math.min(...dec.profile)) : null;
  return {
    points: y.length,
    start: t ? new Date(t[0]).toISOString() : null,
    end: t ? new Date(t[t.length - 1]).toISOString() : null,
    frequency: unit,
    season_length: m,
    filled_gaps: filled,
    min: round(Math.min(...y)), max: round(Math.max(...y)), mean: round(mean(y)), std: round(std(y)),
    last: round(y[y.length - 1]),
    trend_per_step: round(theilSen(y), 5),
    trend_per_season: m > 1 ? round(theilSen(y) * m, 4) : null,
    // Hyndman's strength measures: 0 = none, 1 = dominant
    seasonality_strength: m > 1 ? round(Math.max(0, 1 - vr / (vsr || 1)), 3) : 0,
    trend_strength: round(Math.max(0, 1 - vr / (vtr || 1)), 3),
    noise_scale: round(mad(dec.remainder)),
    peak_phase: peak, peak_at: peak != null ? phaseLabel(peak) : null,
    trough_phase: trough, trough_at: trough != null ? phaseLabel(trough) : null,
  };
}

/** Make a series from whatever the caller has: CSV text, a values array, or [{t,v}] rows. */
export function toSeries({ csv, values, rows, timeCol, valueCol, start, stepMs }) {
  let points;
  if (csv != null) points = parseCsv(csv, { timeCol, valueCol }).points;
  else if (rows) points = rows.map((r) => ({ t: toTime(r.t ?? r.ts ?? r.time), v: Number(r.v ?? r.value) }));
  else if (values) points = values.map((v, i) => ({ t: start != null && stepMs ? toTime(start) + i * stepMs : NaN, v: Number(v) }));
  else throw new Error('give csv, values or rows');
  return regularize(points);
}
