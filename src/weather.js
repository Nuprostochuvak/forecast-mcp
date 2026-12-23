// Hourly temperature from Open-Meteo (free, no key): ERA5 reanalysis for history, the forecast API
// for the last days and the days ahead. A region's temperature is a weighted average over a few
// large cities, roughly by population, because demand follows where people are.
const ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';
const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const UA = { 'user-agent': 'forecast-mcp (+https://github.com/Nuprostochuvak/forecast-mcp)' };

export const REGION_CITIES = {
  US48: [[40.71, -74.01, 0.2], [41.88, -87.63, 0.15], [29.76, -95.37, 0.15], [34.05, -118.24, 0.2], [33.75, -84.39, 0.15], [33.45, -112.07, 0.15]],
  CAL: [[34.05, -118.24, 0.45], [37.77, -122.42, 0.25], [38.58, -121.49, 0.15], [32.72, -117.16, 0.15]],
  TEX: [[29.76, -95.37, 0.35], [32.78, -96.8, 0.35], [29.42, -98.49, 0.15], [30.27, -97.74, 0.15]],
  NY: [[40.71, -74.01, 0.65], [42.65, -73.76, 0.15], [42.89, -78.88, 0.2]],
  FLA: [[25.76, -80.19, 0.35], [27.95, -82.46, 0.3], [28.54, -81.38, 0.2], [30.33, -81.66, 0.15]],
  MIDA: [[39.95, -75.17, 0.35], [38.91, -77.04, 0.3], [40.44, -79.99, 0.2], [39.29, -76.61, 0.15]],
  MIDW: [[41.88, -87.63, 0.4], [44.98, -93.27, 0.2], [39.1, -94.58, 0.2], [42.33, -83.05, 0.2]],
  NE: [[42.36, -71.06, 0.6], [41.82, -71.41, 0.2], [41.76, -72.69, 0.2]],
  NW: [[47.61, -122.33, 0.45], [45.52, -122.68, 0.35], [43.62, -116.2, 0.2]],
  SE: [[33.75, -84.39, 0.45], [33.52, -86.8, 0.3], [32.3, -90.18, 0.25]],
  SW: [[33.45, -112.07, 0.55], [35.08, -106.65, 0.25], [36.17, -115.14, 0.2]],
  CAR: [[35.23, -80.84, 0.4], [35.78, -78.64, 0.35], [34.0, -81.03, 0.25]],
  CENT: [[35.47, -97.52, 0.35], [36.15, -95.99, 0.25], [37.69, -97.34, 0.2], [41.26, -95.93, 0.2]],
  TEN: [[36.16, -86.78, 0.45], [35.15, -90.05, 0.3], [35.96, -83.92, 0.25]],
};

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: UA });
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
  return res.json();
}

/** Hourly temperature (deg C) for a region: Map(ms -> value), from startMs to `forecastDays` ahead. */
export async function fetchRegionTemps(region, opts = {}) {
  return (await fetchRegionWeather(region, opts)).temp;
}

/** Hourly weather for a region: { temp: Map(ms -> deg C), rad: Map(ms -> W/m2 shortwave) }. */
export async function fetchRegionWeather(region, { startMs, forecastDays = 3, fetchImpl = fetch } = {}) {
  const cities = REGION_CITIES[region];
  if (!cities) throw new Error(`no weather cities for region ${region}`);
  const lat = cities.map((c) => c[0]).join(','), lon = cities.map((c) => c[1]).join(',');
  const now = Date.now();
  const perCity = cities.map(() => new Map()), radCity = cities.map(() => new Map());
  const add = (body) => {
    const list = Array.isArray(body) ? body : [body];
    list.forEach((b, k) => b.hourly.time.forEach((t, i) => {
      const ms = Date.parse(`${t}:00Z`), v = b.hourly.temperature_2m[i], r = b.hourly.shortwave_radiation?.[i];
      if (v != null) perCity[k].set(ms, v);
      if (r != null) radCity[k].set(ms, r);
    }));
  };
  // reanalysis lags ~5 days; the forecast API covers the last 7 days and the days ahead (overrides)
  const archEnd = now - 6 * 864e5;
  if (startMs < archEnd) {
    add(await getJson(`${ARCHIVE}?latitude=${lat}&longitude=${lon}&start_date=${day(startMs)}&end_date=${day(archEnd)}&hourly=temperature_2m,shortwave_radiation&timezone=UTC`, fetchImpl));
  }
  add(await getJson(`${FORECAST}?latitude=${lat}&longitude=${lon}&hourly=temperature_2m,shortwave_radiation&past_days=7&forecast_days=${forecastDays}&timezone=UTC`, fetchImpl));
  const avg = (maps) => {
    const out = new Map();
    for (const t of maps[0].keys()) {
      let s = 0, w = 0;
      cities.forEach((c, k) => { const v = maps[k].get(t); if (v != null) { s += c[2] * v; w += c[2]; } });
      if (w > 0.5) out.set(t, s / w);
    }
    return out;
  };
  return { temp: avg(perCity), rad: avg(radCity) };
}
