// Read a time series from ClickHouse over its HTTP interface (no driver needed).
// The query must return two columns: time, value. Only SELECT/WITH queries are sent, with readonly=1,
// so an agent using this tool cannot change data.
//
// Connection: CLICKHOUSE_URL (default http://localhost:8123), CLICKHOUSE_USER, CLICKHOUSE_PASSWORD.
// Credentials are read from the environment, never from tool arguments.

export function assertReadOnly(sql) {
  const s = sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!/^(select|with)\b/i.test(s)) throw new Error('only SELECT / WITH queries are allowed');
  if (/;\s*\S/.test(s)) throw new Error('one statement only');
  return s.replace(/;\s*$/, '');
}

export async function queryClickHouse(sql, { url = process.env.CLICKHOUSE_URL || 'http://localhost:8123', fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const q = assertReadOnly(sql);
  const u = new URL(url);
  u.searchParams.set('readonly', '1');
  u.searchParams.set('max_result_rows', '200000');
  const headers = { 'Content-Type': 'text/plain' };
  if (process.env.CLICKHOUSE_USER) headers['X-ClickHouse-User'] = process.env.CLICKHOUSE_USER;
  if (process.env.CLICKHOUSE_PASSWORD) headers['X-ClickHouse-Key'] = process.env.CLICKHOUSE_PASSWORD;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(u.toString(), { method: 'POST', headers, body: `${q} FORMAT JSONCompact`, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`ClickHouse ${res.status}: ${text.slice(0, 300)}`);
    const body = JSON.parse(text);
    if (!body.meta || body.meta.length < 2) throw new Error('query must return two columns: time, value');
    return body.data.map(([t, v]) => ({ t, v }));
  } finally {
    clearTimeout(timer);
  }
}
