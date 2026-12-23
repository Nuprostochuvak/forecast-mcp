// U.S. Energy Information Administration (EIA) API v2: hourly electricity demand by grid region.
// Free key from https://www.eia.gov/opendata/ ; read from the EIA_API_KEY environment variable only.
//   respondents (regions): US48, CAL, CAR, CENT, FLA, MIDA, MIDW, NE, NY, NW, SE, SW, TEN, TEX
//   types: D = demand (actual), DF = EIA's day-ahead demand forecast, NG = net generation
const BASE = 'https://api.eia.gov/v2/electricity/rto/region-data/data/';

const hourStr = (ms) => new Date(ms).toISOString().slice(0, 13); // YYYY-MM-DDTHH (UTC)

/**
 * Fetch hourly values for one region and type between two times (ms, UTC).
 * Returns rows [{ t: ms, v: number }] sorted by time; missing values are skipped.
 */
export async function fetchEia({ respondent = 'US48', type = 'D', startMs, endMs = Date.now(), apiKey = process.env.EIA_API_KEY, fetchImpl = fetch } = {}) {
  if (!apiKey) throw new Error('EIA_API_KEY is not set');
  if (!/^[A-Z0-9]{2,6}$/.test(respondent) || !/^[A-Z]{1,3}$/.test(type)) throw new Error('bad respondent or type');
  const out = [];
  for (let offset = 0; ; offset += 5000) {
    // brackets stay literal, as in EIA's own examples (an encoded form is refused by some gateways)
    const enc = (v) => encodeURIComponent(v);
    const q = [
      `api_key=${enc(apiKey)}`, 'frequency=hourly', 'data[0]=value',
      `facets[respondent][]=${respondent}`, `facets[type][]=${type}`,
      `start=${hourStr(startMs)}`, `end=${hourStr(endMs)}`,
      'sort[0][column]=period', 'sort[0][direction]=asc', `offset=${offset}`, 'length=5000',
    ].join('&');
    const res = await fetchImpl(`${BASE}?${q}`, { headers: { accept: 'application/json', 'user-agent': 'forecast-mcp/0.2 (+https://github.com/Nuprostochuvak/forecast-mcp)' } });
    // never echo the URL: it carries the key
    if (!res.ok) {
      let why = '';
      try { const b = await res.json(); why = String(b?.error?.message || b?.error?.code || b?.error || b?.message || ''); } catch {}
      why = why.split(apiKey).join('***').slice(0, 200);
      throw new Error(`EIA API ${res.status} for ${respondent}/${type}${why ? `: ${why}` : ''}`);
    }
    const body = await res.json();
    const data = body?.response?.data;
    if (!Array.isArray(data)) throw new Error(`EIA API: unexpected response for ${respondent}/${type}`);
    for (const d of data) {
      const v = d.value == null || d.value === '' ? NaN : Number(d.value);
      if (Number.isFinite(v)) out.push({ t: Date.parse(`${d.period}:00:00Z`), v });
    }
    if (data.length < 5000) break;
  }
  out.sort((a, b) => a.t - b.t);
  return out.filter((r, i) => i === 0 || r.t !== out[i - 1].t);
}
