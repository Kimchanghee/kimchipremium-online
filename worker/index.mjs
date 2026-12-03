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
  const r = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': UA },
    cf: { cacheTtl: ttl, cacheEverything: true },
    signal: AbortSignal.timeout(ms),
  });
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/premium' && url.pathname !== '/api/premium/') return json({ error: 'not_found' }, 404, 60);
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, 0);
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
