// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), no dependencies.
// Gives an LLM client (Claude, an IDE agent, your own agent) tools to load a series, describe it,
// forecast it with intervals, find anomalies and compare models, so the model can answer
// "what will load be tomorrow at 14:00 and how sure are you?" from numbers it computed, not guessed.
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { load, analyze, runForecast, seasonFor, publicView } from './analyze.js';
import { describe } from './series.js';
import { detectAnomalies } from './anomaly.js';
import { MODELS } from './models.js';
import { svgChart, markdown } from './report.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version;
const PROTOCOL = '2025-06-18';

const SOURCE = {
  path: { type: 'string', description: 'CSV file with a time column and a value column' },
  csv: { type: 'string', description: 'CSV text, if there is no file' },
  values: { type: 'array', items: { type: 'number' }, description: 'plain list of values, oldest first' },
  start: { type: 'string', description: 'with values: time of the first value (ISO)' },
  step_ms: { type: 'number', description: 'with values: milliseconds between values' },
  eia_region: { type: 'string', description: 'U.S. grid region for live hourly electricity demand from the EIA API (US48, CAL, TEX, NY, FLA, MIDA, MIDW, NE, NW, SE, SW, CAR, CENT, TEN); key from EIA_API_KEY' },
  eia_days: { type: 'number', description: 'days of EIA history to load (7-365, default 60)' },
  clickhouse_sql: { type: 'string', description: 'read-only SELECT returning (time, value); connection from CLICKHOUSE_URL / _USER / _PASSWORD' },
  time_column: { type: 'string' }, value_column: { type: 'string' },
  season: { type: 'number', description: 'season length in steps; omit to detect' },
};

const src = (a) => ({ path: a.path, csv: a.csv, values: a.values, start: a.start, stepMs: a.step_ms, clickhouse_sql: a.clickhouse_sql, eia_region: a.eia_region, eia_days: a.eia_days, timeCol: a.time_column, valueCol: a.value_column });

export const TOOLS = [
  {
    name: 'describe_series',
    description: 'Load a time series and summarise it: range, frequency, detected season length, trend per step and per season, seasonality and trend strength (0..1), noise scale, and when the peak and trough of the cycle occur.',
    inputSchema: { type: 'object', properties: SOURCE },
    run: async (a) => { const s = await load(src(a)); return describe(s, seasonFor(s, a.season)); },
  },
  {
    name: 'forecast',
    description: 'Forecast the next steps with 80% and 95% prediction intervals. The model is chosen by rolling-origin backtest unless one is named; the result includes backtest accuracy and the improvement over a seasonal-naive baseline, so you can say how much to trust it.',
    inputSchema: { type: 'object', properties: { ...SOURCE, horizon: { type: 'number' }, model: { type: 'string', enum: ['auto', ...MODELS.map((m) => m.name)] }, levels: { type: 'array', items: { type: 'number' } }, clean: { type: 'boolean', description: 'replace detected anomalies before fitting' } } },
    run: async (a) => { const s = await load(src(a)); return publicView(runForecast(s, { horizon: a.horizon, season: a.season, model: a.model || 'auto', levels: a.levels || [80, 95], clean: !!a.clean })); },
  },
  {
    name: 'detect_anomalies',
    description: 'Find spikes, dips and outages: points far from the robust baseline (trend + seasonal profile), merged into episodes with time, expected value, deviation and a robust z-score.',
    inputSchema: { type: 'object', properties: { ...SOURCE, threshold: { type: 'number', description: 'robust sigmas, default 4; lower finds more' } } },
    run: async (a) => { const s = await load(src(a)); return publicView(detectAnomalies(s, seasonFor(s, a.season), { threshold: a.threshold ?? 4 })); },
  },
  {
    name: 'compare_models',
    description: 'Backtest every model that fits the data and return their MAE, RMSE, sMAPE and MASE (MASE < 1 means better than the seasonal-naive baseline).',
    inputSchema: { type: 'object', properties: { ...SOURCE, horizon: { type: 'number' } } },
    run: async (a) => { const s = await load(src(a)); const f = runForecast(s, { horizon: a.horizon, season: a.season }); return { season_length: f.season_length, horizon: f.horizon, models: f.models_compared }; },
  },
  {
    name: 'write_report',
    description: 'Run the full analysis (summary, forecast, anomalies) and write a markdown report and, optionally, an SVG chart to files the user can open.',
    inputSchema: { type: 'object', properties: { ...SOURCE, horizon: { type: 'number' }, out_md: { type: 'string' }, out_svg: { type: 'string' } }, required: ['out_md'] },
    run: async (a) => {
      const s = await load(src(a));
      const r = analyze(s, { horizon: a.horizon, season: a.season });
      writeFileSync(a.out_md, markdown(publicView(r)));
      if (a.out_svg) writeFileSync(a.out_svg, svgChart(s, r));
      return { written: [a.out_md, a.out_svg].filter(Boolean), model: r.forecast.model, anomaly_episodes: r.anomalies.episodes.length };
    },
  },
];

export async function handle(msg) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return ok({ protocolVersion: params?.protocolVersion || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'forecast-mcp', version: VERSION } });
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
  if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t.name === params?.name);
    if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params?.name}` } };
    try { return ok({ content: [{ type: 'text', text: JSON.stringify(await tool.run(params.arguments || {}), null, 2) }] }); }
    catch (e) { return ok({ content: [{ type: 'text', text: `error: ${e.message}` }], isError: true }); }
  }
  if (id === undefined) return null; // notification
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
}

export function serve(input = process.stdin, output = process.stdout) {
  const rl = createInterface({ input });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'); return; }
    const res = await handle(msg);
    if (res) output.write(JSON.stringify(res) + '\n');
  });
}
