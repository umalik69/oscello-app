// Visitors: one row per day — Shopify sessions funnel (live, any past day) plus a Clarity
// summary saved once a day (Clarity's export only covers the last 1–3 days, 10 calls a day).
const CLARITY_API = 'https://www.clarity.ms/export-data/api/v1/project-live-insights';

export function pkDate(ms = Date.now()) {
  return new Date(ms + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

async function table(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS clarity_days (
    day TEXT PRIMARY KEY, summary TEXT NOT NULL, pages TEXT NOT NULL, fetched_at TEXT NOT NULL)`).run();
}

async function shopifyql(env, gql, q) {
  const d = await gql(env, `query($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } } }`, { q });
  const r = d.shopifyqlQuery;
  if (r.parseErrors && r.parseErrors.length) throw new Error(r.parseErrors.join('; '));
  return (r.tableData && r.tableData.rows) || [];
}

const num = (v) => Math.round(Number(v) || 0);

// Clarity answers a list of { metricName, information: [ {...} ] }; names and keys are read loosely.
export function claritySummary(list) {
  const get = (name) => {
    const m = (list || []).find((x) => String(x.metricName || '').toLowerCase().replace(/\s/g, '') === name);
    return (m && m.information && m.information[0]) || {};
  };
  const pick = (o, ...keys) => { for (const k of keys) if (o[k] != null) return Number(o[k]); return null; };
  return {
    sessions: pick(get('traffic'), 'totalSessionCount', 'sessionsCount'),
    bots: pick(get('traffic'), 'totalBotSessionCount'),
    pagesPerSession: pick(get('traffic'), 'pagesPerSessionPercentage', 'PagesPerSessionPercentage'),
    scroll: pick(get('scrolldepth'), 'averageScrollDepth'),
    activeTime: pick(get('engagementtime'), 'activeTime'),
    totalTime: pick(get('engagementtime'), 'totalTime'),
    rage: pick(get('rageclickcount'), 'sessionsCount'),
    dead: pick(get('deadclickcount'), 'sessionsCount'),
    quickback: pick(get('quickbackclick'), 'sessionsCount'),
    errors: pick(get('scripterrorcount'), 'sessionsCount'),
  };
}

// Pages where people struggled most (rage / dead / quick-back clicks), from the URL breakdown.
export function clarityPages(list) {
  const pages = {};
  for (const m of list || []) {
    const name = String(m.metricName || '').toLowerCase().replace(/\s/g, '');
    for (const row of m.information || []) {
      const url = row.Url || row.URL || row.url;
      if (!url) continue;
      let path = url;
      try { path = new URL(url).pathname; } catch {}
      const p = pages[path] || (pages[path] = { path, sessions: 0, rage: 0, dead: 0, quickback: 0, scroll: null });
      const n = Number(row.sessionsCount || row.totalSessionCount || 0);
      if (name === 'traffic') p.sessions += Number(row.totalSessionCount || 0);
      else if (name === 'rageclickcount') p.rage += n;
      else if (name === 'deadclickcount') p.dead += n;
      else if (name === 'quickbackclick') p.quickback += n;
      else if (name === 'scrolldepth' && row.averageScrollDepth != null) p.scroll = Number(row.averageScrollDepth);
    }
  }
  return Object.values(pages)
    .map((p) => ({ ...p, trouble: p.rage + p.dead + p.quickback }))
    .sort((a, b) => b.trouble - a.trouble || b.sessions - a.sessions)
    .slice(0, 10);
}

async function claritCall(env, extra = '') {
  const res = await fetch(`${CLARITY_API}?numOfDays=1${extra}`, { headers: { authorization: `Bearer ${env.CLARITY_TOKEN}`, 'content-type': 'application/json' } });
  if (!res.ok) throw new Error(`Clarity ${res.status}: ${(await res.text()).slice(0, 150)}`);
  return res.json();
}

// Saves today's Clarity summary (last 24 hours). Two calls of Clarity's ten a day.
export async function saveClarityDay(env) {
  if (!env.CLARITY_TOKEN) return { ok: false, error: 'CLARITY_TOKEN is not set in Cloudflare.' };
  await table(env);
  const [all, byUrl] = await Promise.all([claritCall(env), claritCall(env, '&dimension1=URL')]);
  const day = pkDate();
  await env.DB.prepare(`INSERT INTO clarity_days (day, summary, pages, fetched_at) VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(day) DO UPDATE SET summary = excluded.summary, pages = excluded.pages, fetched_at = excluded.fetched_at`)
    .bind(day, JSON.stringify(claritySummary(all)), JSON.stringify(clarityPages(byUrl))).run();
  return { ok: true, day };
}

export async function ownerVisitors(request, env, gql, url, json) {
  await table(env);
  if (url.pathname === '/api/visitors/clarity-now' && request.method === 'POST') {
    try { return json(await saveClarityDay(env)); } catch (e) { return json({ error: e.message }, 502); }
  }
  if (url.pathname === '/api/visitors/day') {
    const d = url.searchParams.get('d') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json({ error: 'Bad date' }, 400);
    const cities = await shopifyql(env, gql, `FROM sessions SHOW sessions GROUP BY session_city SINCE ${d} UNTIL ${d} ORDER BY sessions DESC LIMIT 10`);
    const row = await env.DB.prepare('SELECT summary, pages FROM clarity_days WHERE day = ?').bind(d).first();
    return json({
      day: d,
      cities: cities.map((c) => ({ city: c.session_city || 'Unknown', sessions: num(c.sessions) })),
      clarity: row ? JSON.parse(row.summary) : null,
      pages: row ? JSON.parse(row.pages) : [],
    });
  }
  if (url.pathname === '/api/visitors') {
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 30));
    const rows = await shopifyql(env, gql, `FROM sessions SHOW sessions, sessions_with_cart_additions, sessions_that_reached_checkout, sessions_that_completed_checkout TIMESERIES day SINCE -${days - 1}d UNTIL today`);
    const cl = (await env.DB.prepare('SELECT day, summary FROM clarity_days').all()).results || [];
    const byDay = Object.fromEntries(cl.map((r) => [r.day, JSON.parse(r.summary)]));
    return json({
      clarityReady: !!env.CLARITY_TOKEN,
      project: env.CLARITY_PROJECT || '',
      days: rows.map((r) => ({
        day: String(r.day).slice(0, 10),
        visitors: num(r.sessions), carts: num(r.sessions_with_cart_additions),
        checkouts: num(r.sessions_that_reached_checkout), orders: num(r.sessions_that_completed_checkout),
        clarity: byDay[String(r.day).slice(0, 10)] || null,
      })).reverse(),
    });
  }
  return json({ error: 'Not found' }, 404);
}
