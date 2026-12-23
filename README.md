# forecast-mcp

Forecasting and anomaly detection for time series, as a CLI and as an **MCP server**, so an LLM
(Claude, an IDE agent, your own agent) can act as an analytics assistant that answers from numbers
it computed, not numbers it guessed.

- **Forecast** the next hours, days or weeks with **80% / 95% prediction intervals**.
- **Picks the model itself** by rolling-origin backtest and tells you how much better it is than
  the "same time last cycle" baseline, so you know how far to trust it.
- **Finds the cycles**: daily, weekly (hour-of-week), monthly, from the data.
- **Flags anomalies**: spikes, dips, outages, with expected value and a robust z-score, in batch
  or **streaming** mode (`src/stream.js`, causal: each score uses only past data).
- **Reads from CSV or ClickHouse** (read-only queries over the HTTP interface).
- **Zero dependencies.** Node 18+.

![forecast chart](docs/sample-chart.svg)

## Accuracy, measured

**Public benchmark.** On the [Numenta Anomaly Benchmark](https://github.com/numenta/NAB)
(58 labelled real-world and artificial series, real-time rules, NAB's own scorer) the streaming
detector scores **57.0** (standard profile): above Random Cut Forest (51.7), Twitter ADVec (47.1)
and Windowed Gaussian (39.6), just below earthgecko Skyline (58.2), behind learning-based leaders
such as Numenta HTM (70.5). Its one tuned setting was chosen on half of the files and checked on the
other half. Details, the full table and the split: [docs/nab.md](docs/nab.md).

**Synthetic data with known answers.** On synthetic data with known structure and injected anomalies ([full evaluation](docs/eval.md)):

| | hourly load (10 weeks) | daily orders (2 years) |
|---|---|---|
| error vs seasonal-naive baseline | **42% lower** | **40% lower** |
| 95% interval actually covers | 94.4% | 94.1% |
| anomalies found / precision | 14 of 14 / 93% | 10 of 10 / 100% |

Holdout data is never seen by model selection. The eval also shows the limits: on a random walk
nothing beats "last value" by much (4%), the intervals run narrow (90% for a 95% band), and you
want `--threshold 5` to avoid false alarms.


## Live data: U.S. electricity demand (EIA)

With a free [EIA API key](https://www.eia.gov/opendata/) in `EIA_API_KEY`:

```bash
node bin/forecast.js --eia CAL --days 60 --md cal.md --svg cal.svg   # California, hourly demand
```

The MCP tools accept `eia_region` too (US48, CAL, TEX, NY, FLA, MIDA, MIDW, NE, NW, SE, SW, CAR, CENT,
TEN), so an assistant can answer "what will Texas demand peak at tomorrow?" from live data.

`scripts/daily-eia.js` runs every day on a server: it forecasts the next 48 hours for each region,
keeps every forecast, and once the actual demand arrives scores its first 24 hours, out of sample,
next to EIA's own day-ahead forecast for the same hours. Two models compete per region: one that
sees only past demand, and `weather_regression` (`src/weather-model.js`): a year of hourly demand
explained by an hour-of-week profile, heating and cooling degrees from hourly temperature (Open-Meteo,
no key, weighted over the region's big cities) and U.S. holidays, fitted by ridge least squares with
anchored to the same hour one day earlier. On a held-out fortnight of real data its day-ahead error
was 2.9% against 4.3% for "same hour yesterday" ([docs/eia-eval.md](docs/eia-eval.md); observed
temperatures, so the live score is the one to quote). The model with the
lower day-ahead error over the last 14 days is published; both are scored live. Output:
`index.html`, an SVG chart and a markdown report per region.

## Deploy on a server

`deploy/install.sh` installs it on Debian/Ubuntu: a no-login system user, code owned by root,
the key in a mode-640 file, a sandboxed systemd service (read-only system, no home directories, no
new privileges, outbound network only) and a daily timer. It opens no ports. Claude Desktop can use
the server's MCP tools over ssh (`ssh you@server forecast-mcp`).

```bash
curl -fsSLO https://raw.githubusercontent.com/Nuprostochuvak/forecast-mcp/main/deploy/install.sh
less install.sh && sudo bash install.sh     # asks for the EIA key once, input hidden
```

## CLI

```bash
node bin/forecast.js data/hourly_load.csv                 # markdown report to stdout
node bin/forecast.js sales.csv --horizon 14 --svg chart.svg --md report.md
node bin/forecast.js metrics.csv --time ts --value rps --json
cat values.csv | node bin/forecast.js -
CLICKHOUSE_URL=http://ch:8123 node bin/forecast.js --clickhouse \
  "SELECT toStartOfHour(ts) AS t, count() FROM requests WHERE ts > now() - INTERVAL 60 DAY GROUP BY t ORDER BY t"
```

Example output: [docs/sample-report.md](docs/sample-report.md).

| option | |
|---|---|
| `--horizon N` | steps ahead (default: one base cycle, e.g. 24 for hourly data) |
| `--season M` | cycle length in steps (default: detected) |
| `--model` | `auto`, `naive`, `seasonal_naive`, `drift`, `holt_damped`, `holt_winters`, `seasonal_trend` |
| `--threshold Z` | anomaly threshold in robust sigmas (default 4) |
| `--clean` | fill detected anomalies before fitting (off by default, see eval) |
| `--md`, `--svg`, `--json` | outputs |

## MCP server: the analytics assistant

```json
{ "mcpServers": { "forecast": { "command": "node", "args": ["/path/to/forecast-mcp/bin/forecast-mcp.js"] } } }
```

For ClickHouse, add `"env": { "CLICKHOUSE_URL": "...", "CLICKHOUSE_USER": "...", "CLICKHOUSE_PASSWORD": "..." }`.
Credentials stay in the environment and never pass through the model. Only single
`SELECT`/`WITH` statements are sent, with `readonly=1`.

| tool | what it gives the model |
|---|---|
| `describe_series` | range, frequency, cycle length, trend per step and per cycle, seasonality and trend strength, noise, when the peak and trough happen |
| `forecast` | point forecast with 80/95% intervals, chosen model, backtest accuracy, improvement over baseline |
| `detect_anomalies` | episodes with time, kind, expected value, deviation, z-score |
| `compare_models` | backtest table for every model |
| `write_report` | markdown report and SVG chart on disk |

Every tool takes the data as a file `path`, `csv` text, a `values` array (with optional `start` and
`step_ms`) or a `clickhouse_sql` query.

Questions it handles well:

- "What will requests per second be tomorrow at 14:00, and what's the worst case?"
- "Was last night's drop an incident or normal for a Sunday?"
- "Which day of the week is peak, and how fast is traffic growing per week?"
- "List the anomalies this month and how far off each one was."

## How it works

Season length comes from autocorrelation of the detrended series; a longer cycle made of whole base
cycles (hour-of-week) is tested on per-cycle averages, where it shows up. Six models are backtested
with rolling origins and the lowest MASE wins. Prediction intervals come from the backtest errors:
each error is divided by a robust scale for its step, the errors are pooled, and the conformal (n+1)
quantile is scaled back per step. Anomalies are points far from a robust baseline (two-cycle moving
median plus a median seasonal profile), found in two passes so a deep outage doesn't bend the
baseline around itself.

## Develop

```bash
npm test          # node:test, no installs
npm run data      # regenerate synthetic datasets (seeded)
npm run eval      # rerun the evaluation -> docs/eval-results.json
node scripts/nab.js NAB   # Numenta Anomaly Benchmark run, see docs/nab.md
```

## License

MIT
