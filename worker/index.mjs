// Tiny /api/* Worker (runs ONLY for /api/*; everything else is served by the free static assets layer).
// GET /api/premium -> live premiums. Upbit has no CORS, so the browser cannot call it directly.
// Cache API >= 30 s; on upstream failure returns 503 JSON so the page keeps showing its build snapshot.
//
// 2026-12-03 fix (root cause verified from a Cloudflare edge worker in PDX/US):
//   data-api.binance.vision -> 403 Forbidden, api.binance.com -> 451 restricted location.
//   The old build() had Binance as a hard dependency, so every request ended in
//   "upstream_unavailable" and the page kept showing its 2026-10-25 snapshot.
// Now each leg has its own fallback chain and the endpoint only fails when no source at all works:
//   KRW  : Upbit -> Bithumb -> Coinone
//   USD  : Bitfinex -> Kraken -> Gate.io
//   FX   : Frankfurter (ECB) -> open.er-api.com
// Response shape is unchanged (coins[].upbitKrw / binanceUsdt, fx.usdKrw / usdtKrw) so the existing
// browser island keeps working; extra fields (sources, degraded) are additive.
import { premiumPct } from '../src/lib/calc.mjs';

const COINS = ['BTC', 'ETH', 'XRP', 'SOL', 'DOGE', 'ADA', 'TRX', 'LINK', 'AVAX', 'DOT', 'BCH', 'XLM', 'ETC', 'SUI', 'HBAR', 'AAVE', 'NEAR', 'APT', 'UNI'];
const TTL = 30;
const UA = 'kimchipremium.online (+https://kimchipremium.online/about)';

const json = (body, status, maxAge) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': `public, max-age=${maxAge}`,
      'access-control-allow-origin': '*',
    },
  });

async function getJson(url, ttl = TTL, ms = 4000) {
  const headers = { accept: 'application/json', 'user-agent': UA };
  let r = await fetch(url, { headers, cf: { cacheTtl: ttl, cacheEverything: true }, signal: AbortSignal.timeout(ms) });
  // cacheEverything also stores error replies for the whole ttl (a single Gate.io 429 blanked a coin chart for minutes),
  // so ask the origin once more without the cache before giving up.
  if (r.status === 429 || r.status >= 500) r = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json();
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/* ---------------- KRW leg ---------------- */

async function upbitKrw() {
  const markets = [...COINS.map((c) => 'KRW-' + c), 'KRW-USDT'].join(',');
  const list = await getJson('https://api.upbit.com/v1/ticker?markets=' + markets);
  const krw = new Map();
  let usdtKrw = null;
  for (const t of list || []) {
    const sym = String(t.market || '').replace('KRW-', '');
    const price = num(t.trade_price);
    if (!price) continue;
    if (sym === 'USDT') usdtKrw = price;
    else krw.set(sym, price);
  }
  return { name: 'Upbit', krw, usdtKrw };
}

async function bithumbKrw() {
  const d = await getJson('https://api.bithumb.com/public/ticker/ALL_KRW');
  const data = d?.data || {};
  const krw = new Map();
  let usdtKrw = null;
  for (const c of COINS) {
    const p = num(data[c]?.closing_price);
    if (p) krw.set(c, p);
  }
  usdtKrw = num(data.USDT?.closing_price);
  if (!krw.size) throw new Error('bithumb empty');
  return { name: 'Bithumb', krw, usdtKrw };
}

async function coinoneKrw() {
  const d = await getJson('https://api.coinone.co.kr/ticker?currency=all');
  const krw = new Map();
  let usdtKrw = null;
  for (const [k, v] of Object.entries(d || {})) {
    const sym = k.toUpperCase();
    const p = num(v?.last);
    if (!p) continue;
    if (sym === 'USDT') usdtKrw = p;
    else if (COINS.includes(sym)) krw.set(sym, p);
  }
  if (!krw.size) throw new Error('coinone empty');
  return { name: 'Coinone', krw, usdtKrw };
}

/* ---------------- USD leg ---------------- */

async function bitfinexUsd() {
  const pairs = COINS.map((c) => 't' + c + 'USD').join(',');
  const rows = await getJson('https://api-pub.bitfinex.com/v2/tickers?symbols=' + pairs);
  const usd = new Map();
  for (const r of rows || []) {
    if (!Array.isArray(r)) continue;
    const sym = String(r[0] || '').replace(/^t/, '').replace(/USD$/, '').toUpperCase();
    const p = num(r[7]); // last price
    if (COINS.includes(sym) && p) usd.set(sym, p);
  }
  if (!usd.size) throw new Error('bitfinex empty');
  return { name: 'Bitfinex', usd };
}

const krakenKey = (c) => (c === 'BTC' ? 'XBT' : c);

async function krakenUsd() {
  const pairs = COINS.map((c) => krakenKey(c) + 'USD').join(',');
  const d = await getJson('https://api.kraken.com/0/public/Ticker?pair=' + pairs);
  const res = d?.result || {};
  const keys = Object.keys(res);
  const usd = new Map();
  for (const c of COINS) {
    const base = krakenKey(c);
    const hit = keys.find((k) => k === base + 'USD' || k === 'X' + base + 'ZUSD' || k === base + 'ZUSD' || k === 'X' + base + 'USD');
    const p = hit ? num(res[hit]?.c?.[0]) : null;
    if (p) usd.set(c, p);
  }
  if (!usd.size) throw new Error('kraken empty');
  return { name: 'Kraken', usd };
}

async function gateioUsd() {
  const rows = await getJson('https://api.gateio.ws/api/v4/spot/tickers', 30, 5000);
  const want = new Set(COINS.map((c) => c + '_USDT'));
  const usd = new Map();
  for (const r of rows || []) {
    const pair = String(r?.currency_pair || '');
    if (!want.has(pair)) continue;
    const p = num(r.last);
    if (p) usd.set(pair.replace('_USDT', ''), p);
  }
  if (!usd.size) throw new Error('gateio empty');
  return { name: 'Gate.io', usd };
}

/* ---------------- FX leg ---------------- */

async function frankfurter() {
  const d = await getJson('https://api.frankfurter.dev/v1/latest?base=USD&symbols=KRW', 3600);
  const rate = num(d?.rates?.KRW);
  if (!rate) throw new Error('frankfurter empty');
  return { name: 'Frankfurter (ECB)', usdKrw: rate, date: d.date || null };
}

async function erapi() {
  const d = await getJson('https://open.er-api.com/v6/latest/USD', 3600);
  const rate = num(d?.rates?.KRW);
  if (!rate) throw new Error('er-api empty');
  return { name: 'open.er-api.com', usdKrw: rate, date: String(d.time_last_update_utc || '').slice(5, 16) || null };
}

/* ---------------- merge ---------------- */

async function firstOf(chain) {
  const errors = [];
  for (const fn of chain) {
    try {
      const v = await fn();
      return { value: v, errors };
    } catch (e) {
      errors.push(String(e && e.message ? e.message : e).slice(0, 80));
    }
  }
  return { value: null, errors };
}

/** Merge maps in chain order: the first source that has a coin wins, later ones fill gaps. */
async function mergedMap(chain, field) {
  const errors = [];
  const out = new Map();
  const used = [];
  let extra = null;
  for (const fn of chain) {
    try {
      const r = await fn();
      used.push(r.name);
      for (const [k, v] of r[field]) if (!out.has(k)) out.set(k, v);
      if (extra == null && r.usdtKrw != null) extra = r.usdtKrw;
      if (out.size >= COINS.length && extra != null) break;
    } catch (e) {
      errors.push(String(e && e.message ? e.message : e).slice(0, 80));
    }
  }
  return { map: out, used, extra, errors };
}

async function build() {
  const [krwLeg, usdLeg, fxLeg] = await Promise.all([
    mergedMap([upbitKrw, bithumbKrw, coinoneKrw], 'krw'),
    mergedMap([bitfinexUsd, krakenUsd, gateioUsd], 'usd'),
    firstOf([frankfurter, erapi]),
  ]);

  if (!krwLeg.map.size) throw new Error('no KRW source');
  if (!usdLeg.map.size) throw new Error('no USD source');

  const usdKrw = fxLeg.value?.usdKrw ?? null;
  const usdtKrw = krwLeg.extra ?? null;

  const coins = COINS.filter((c) => krwLeg.map.has(c) && usdLeg.map.has(c)).map((c) => {
    const krw = krwLeg.map.get(c);
    const usd = usdLeg.map.get(c);
    return {
      symbol: c,
      upbitKrw: krw,
      binanceUsdt: usd,
      premiumFx: usdKrw ? premiumPct(krw, usd, usdKrw) : null,
      premiumUsdt: usdtKrw ? premiumPct(krw, usd, usdtKrw) : null,
    };
  });

  return {
    asOf: new Date().toISOString(),
    fx: { usdKrw, usdKrwDate: fxLeg.value?.date ?? null, usdtKrw },
    coins,
    source: [
      `KRW ${krwLeg.used.join('+') || '-'}`,
      `USD ${usdLeg.used.join('+') || '-'}`,
      `FX ${fxLeg.value?.name ?? '-'}`,
    ].join(' / '),
    sources: { krw: krwLeg.used, usd: usdLeg.used, fx: fxLeg.value?.name ?? null },
    degraded: !(usdKrw && usdtKrw) || coins.length < COINS.length,
    upstreamErrors: [...krwLeg.errors, ...usdLeg.errors, ...fxLeg.errors].slice(0, 8),
  };
}

/* ---------------- history (2026-12-09) ----------------
   GET /api/history?sym=BTC&range=24h|7d|30d
   Premium series computed from candle closes: Upbit KRW candles (KRW leg), Gate.io USDT candles (USD leg),
   Upbit KRW-USDT candles (USDT basis) and Frankfurter ECB daily rates (FX basis, last fixing on or before the candle).
   sym=USDT returns the tether premium (Upbit KRW-USDT ÷ ECB rate − 1). Nothing is interpolated: a point exists
   only when every leg has a candle with the same start time. */
const RANGES = {
  '24h': { upbit: 'minutes/60', gate: '1h', count: 24, ttl: 300 },
  '7d': { upbit: 'minutes/240', gate: '4h', count: 42, ttl: 900 },
  '30d': { upbit: 'days', gate: '1d', count: 30, ttl: 1800 },
};
const utcSec = (s) => Math.round(Date.parse(String(s).replace(/Z?$/, 'Z')) / 1000);

async function upbitCandles(market, r) {
  const rows = await getJson(`https://api.upbit.com/v1/candles/${r.upbit}?market=${market}&count=${r.count}`, r.ttl);
  const m = new Map();
  for (const c of rows || []) { const p = num(c.trade_price); if (p) m.set(utcSec(c.candle_date_time_utc), p); }
  if (!m.size) throw new Error('upbit candles empty ' + market);
  return m;
}
async function gateCandles(sym, r) {
  const rows = await getJson(`https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${sym}_USDT&interval=${r.gate}&limit=${r.count}`, r.ttl, 5000);
  const m = new Map();
  for (const c of rows || []) { const p = num(c?.[2]); if (p) m.set(Number(c[0]), p); }
  if (!m.size) throw new Error('gate candles empty ' + sym);
  return m;
}
async function fxSeries(days) {
  const from = new Date(Date.now() - (days + 7) * 86400e3).toISOString().slice(0, 10);
  const d = await getJson(`https://api.frankfurter.dev/v1/${from}..?base=USD&symbols=KRW`, 3600, 7000);
  const list = Object.entries(d?.rates || {}).map(([day, v]) => [day, num(v?.KRW)]).filter((x) => x[1]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  if (!list.length) throw new Error('frankfurter series empty');
  return list;
}
// ECB fixes ~16:00 CET; use the latest fixing dated strictly before the candle's UTC day, or that day after 15:00 UTC.
function fxAt(list, sec) {
  const t = new Date(sec * 1000);
  const day = t.toISOString().slice(0, 10);
  let best = null;
  for (const [d, v] of list) {
    if (d < day || (d === day && t.getUTCHours() >= 15)) best = { date: d, rate: v };
    else break;
  }
  return best;
}

async function buildHistory(sym, rangeKey) {
  const r = RANGES[rangeKey];
  const days = rangeKey === '30d' ? 31 : rangeKey === '7d' ? 8 : 2;
  const isUsdt = sym === 'USDT';
  const [krw, usd, usdt, fx] = await Promise.all([
    isUsdt ? null : upbitCandles('KRW-' + sym, r),
    isUsdt ? null : gateCandles(sym, r),
    upbitCandles('KRW-USDT', r),
    fxSeries(days).catch(() => null),
  ]);
  const times = [...(isUsdt ? usdt : krw).keys()].sort((a, b) => a - b);
  const points = [];
  for (const t of times) {
    const fxv = fx ? fxAt(fx, t) : null;
    if (isUsdt) {
      const u = usdt.get(t);
      if (!u || !fxv) continue;
      points.push({ t, tether: (u / fxv.rate - 1) * 100, usdtKrw: u, usdKrw: fxv.rate });
      continue;
    }
    const k = krw.get(t), g = usd.get(t), u = usdt.get(t);
    if (!k || !g) continue;
    points.push({
      t,
      fx: fxv ? premiumPct(k, g, fxv.rate) : null,
      usdt: u ? premiumPct(k, g, u) : null,
      krw: k, usd: g,
    });
  }
  if (points.length < 2) throw new Error('not enough aligned candles');
  return {
    sym, range: rangeKey, asOf: new Date().toISOString(), points,
    candle: { '24h': '1시간', '7d': '4시간', '30d': '1일' }[rangeKey],
    sources: isUsdt
      ? ['Upbit KRW-USDT candles', 'Frankfurter (ECB reference rate)']
      : ['Upbit KRW candles', 'Gate.io spot USDT candles', 'Upbit KRW-USDT candles', 'Frankfurter (ECB reference rate)'],
    fxMissing: !fx,
  };
}

/* ---------------- exchange notices (2026-12-09) ----------------
   GET /api/exchange -> Upbit notices (거래·입출금·디지털 자산), Upbit KRW-market warning/caution flags,
   Bithumb KRW-market warning flags and virtual-asset alerts, Bithumb deposit/withdrawal status for the board coins.
   Each block carries its own source URL and fetch time; a failed block is returned as { ok:false } and the page
   renders nothing for it. Nothing is rewritten: titles are passed through as published. */
const NOTICE_CATS = new Set(['거래', '입출금', '디지털 자산']);
async function upbitNotices() {
  const d = await getJson('https://api-manager.upbit.com/api/v1/announcements?os=web&page=1&per_page=30&category=all', 120, 5000);
  const list = (d?.data?.notices || [])
    .filter((n) => NOTICE_CATS.has(n.category))
    .map((n) => ({ id: n.id, title: String(n.title || '').slice(0, 200), category: n.category, at: n.listed_at || n.first_listed_at, url: `https://www.upbit.com/service_center/notice?id=${Number(n.id)}` }))
    .slice(0, 25);
  if (!list.length) throw new Error('upbit notices empty');
  return list;
}
async function upbitWarnings() {
  const rows = await getJson('https://api.upbit.com/v1/market/all?isDetails=true', 300);
  const out = [];
  for (const m of rows || []) {
    if (!String(m.market).startsWith('KRW-')) continue;
    const ev = m.market_event || {};
    const cautions = Object.entries(ev.caution || {}).filter(([, v]) => v === true).map(([k]) => k);
    if (ev.warning === true || cautions.length) out.push({ market: m.market, name: m.korean_name, warning: ev.warning === true, cautions });
  }
  if (!rows?.length) throw new Error('upbit markets empty');
  return out;
}
async function bithumbWarnings() {
  const [all, alerts] = await Promise.all([
    getJson('https://api.bithumb.com/v1/market/all?isDetails=true', 300),
    getJson('https://api.bithumb.com/v1/market/virtual_asset_warning', 300).catch(() => null),
  ]);
  const names = new Map((all || []).map((m) => [m.market, m.korean_name]));
  const byMarket = new Map();
  for (const m of all || []) if (String(m.market).startsWith('KRW-') && m.market_warning === 'CAUTION') byMarket.set(m.market, { market: m.market, name: m.korean_name, warning: true, alerts: [] });
  for (const a of alerts || []) {
    if (!String(a.market).startsWith('KRW-')) continue;
    const row = byMarket.get(a.market) || { market: a.market, name: names.get(a.market) || a.market.slice(4), warning: false, alerts: [] };
    row.alerts.push({ type: a.warning_type, step: a.warning_step, until: a.end_date || null });
    byMarket.set(a.market, row);
  }
  if (!all?.length) throw new Error('bithumb markets empty');
  return { list: [...byMarket.values()], alertsOk: alerts != null };
}
async function bithumbWallet() {
  const d = await getJson('https://api.bithumb.com/public/assetsstatus/ALL', 300);
  const data = d?.data || {};
  const out = {};
  for (const c of [...COINS, 'USDT']) {
    const s = data[c];
    if (s) out[c] = { deposit: Number(s.deposit_status) === 1, withdrawal: Number(s.withdrawal_status) === 1 };
  }
  if (!Object.keys(out).length) throw new Error('bithumb wallet empty');
  return out;
}
async function block(fn, source, url) {
  const fetchedAt = new Date().toISOString();
  try { return { ok: true, source, url, fetchedAt, data: await fn() }; }
  catch (e) { return { ok: false, source, url, fetchedAt, error: String(e && e.message ? e.message : e).slice(0, 80) }; }
}
async function buildExchange() {
  const [notices, upWarn, btWarn, btWallet] = await Promise.all([
    block(upbitNotices, '업비트 공지사항', 'https://www.upbit.com/service_center/notice'),
    block(upbitWarnings, '업비트 Open API 마켓 코드 조회(isDetails)', 'https://docs.upbit.com/'),
    block(bithumbWarnings, '빗썸 Public API 마켓 코드·경보 조회', 'https://apidocs.bithumb.com/'),
    block(bithumbWallet, '빗썸 Public API 입출금 현황', 'https://apidocs.bithumb.com/'),
  ]);
  return { asOf: new Date().toISOString(), upbitNotices: notices, upbitWarnings: upWarn, bithumbWarnings: btWarn, bithumbWallet: btWallet };
}

async function cached(ctx, key, ttl, make) {
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = json(await make(), 200, ttl);
  ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname.replace(/\/$/, '');
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, 0);
    if (p === '/api/history') {
      const sym = String(url.searchParams.get('sym') || '').toUpperCase();
      const range = String(url.searchParams.get('range') || '24h');
      if (!(COINS.includes(sym) || sym === 'USDT') || !RANGES[range]) return json({ error: 'bad_request' }, 400, 60);
      const key = new Request(`${url.origin}/api/history?sym=${sym}&range=${range}`, { method: 'GET' });
      try { return await cached(ctx, key, RANGES[range].ttl, () => buildHistory(sym, range)); }
      catch (e) { return json({ error: 'upstream_unavailable', reason: String(e && e.message ? e.message : e).slice(0, 120) }, 503, 30); }
    }
    if (p === '/api/exchange') {
      const key = new Request(url.origin + '/api/exchange', { method: 'GET' });
      try { return await cached(ctx, key, 120, buildExchange); }
      catch (e) { return json({ error: 'upstream_unavailable' }, 503, 30); }
    }
    if (p !== '/api/premium') return json({ error: 'not_found' }, 404, 60);
    const cache = caches.default;
    const key = new Request(url.origin + '/api/premium', { method: 'GET' });
    const hit = await cache.match(key);
    if (hit) return hit;
    try {
      const res = json(await build(), 200, TTL);
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) {
      return json({ error: 'upstream_unavailable', reason: String(e && e.message ? e.message : e), asOf: new Date().toISOString() }, 503, 10);
    }
  },
};
