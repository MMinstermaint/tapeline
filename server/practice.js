// Practice mode (Joshua, 2026-12-06): replay a random past day of the US 500 (or Wall Street) one candle at a
// time and place pretend spread bets. Uses Alpaca's minute history of SPY (x10 = US 500 points), QQQ (x41 ~ US Tech 100) and DIA
// (x100 = Wall Street points), which go back to 2016, so IG's small weekly price allowance isn't touched.
// Nothing here talks to IG or places real orders. The practice log is kept in practice.json in the data folder.
const fs = require('fs');
const path = require('path');

const DATA = process.env.ALPACA_DATA || 'https://data.alpaca.markets';
const MARKETS = {
  us500: { sym: 'SPY', mult: 10, name: 'US 500', spread: 0.6 },
  wallst: { sym: 'DIA', mult: 100, name: 'Wall Street', spread: 2.4 },
  // QQQ x 41 is within about 1% of the Nasdaq 100 (NDX) since 2016; the ratio drifts a little over the years
  ustech: { sym: 'QQQ', mult: 41, name: 'US Tech 100', spread: 1.2 },
  // a small-cap momentum stock (Ross Cameron style): one of the day's biggest gainers, $1-$20. Priced in cents,
  // like IG's US share bets, so 1 point = 1 cent and £/pt works the same as on the other markets.
  smallcap: { sym: null, mult: 100, name: 'Small-cap gapper', spread: 2 },
};
const SC_FIRST = '2019-01-02';
const FIRST = '2016-01-04';

const offCache = new Map();
function etOff(ms) {
  const h = Math.floor(ms / 3600e3); let off = offCache.get(h);
  if (off == null) { const d = new Date(h * 3600e3); off = Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC'); offCache.set(h, off); }
  return off;
}
const etDay = ms => new Date(ms + etOff(ms)).toISOString().slice(0, 10);
const etMin = ms => Math.floor(((ms + etOff(ms)) % 864e5) / 60e3);

function startPractice({ getSettings, dataDir, log }) {
  const logFile = path.join(dataDir, 'practice.json');
  const cache = new Map(); // market:date -> result (keeps the last few days in memory)
  const H = () => { const s = getSettings(); return { 'APCA-API-KEY-ID': s.alpacaKey, 'APCA-API-SECRET-KEY': s.alpacaSecret }; };
  const feed = () => getSettings().alpacaFeed === 'iex' ? 'iex' : 'sip';

  async function get(url) {
    for (let i = 0; ; i++) {
      let r;
      try { r = await fetch(url, { headers: H(), signal: AbortSignal.timeout(30000) }); } catch { if (i >= 2) throw new Error("Can't reach Alpaca. Try again."); continue; }
      if ((r.status === 429 || r.status >= 500) && i < 2) { await new Promise(r => setTimeout(r, 2000 * (i + 1))); continue; }
      if (r.status === 401 || r.status === 403) throw new Error('Alpaca rejected the keys. Check them in Settings.');
      if (!r.ok) throw new Error(`Alpaca ${r.status}: ${(await r.text()).slice(0, 160)}`);
      return r.json();
    }
  }
  async function minuteBars(sym, start, end) {
    const out = []; let token = '';
    do {
      const j = await get(`${DATA}/v2/stocks/bars?symbols=${sym}&timeframe=1Min&start=${start}&end=${end}&limit=10000&adjustment=split&feed=${feed()}&sort=asc${token ? '&page_token=' + token : ''}`);
      for (const b of (j.bars || {})[sym] || []) out.push({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
      token = j.next_page_token;
    } while (token);
    return out;
  }

  // --- small-cap gappers: the day's biggest % gainers ($1-$20 at yesterday's close, 1M+ shares) ---
  let assets = null;
  async function symbols() {
    if (assets && Date.now() - assets.at < 864e5) return assets.list;
    const a = await get('https://paper-api.alpaca.markets/v2/assets?status=active&asset_class=us_equity');
    assets = { at: Date.now(), list: a.filter(x => ['NASDAQ', 'NYSE', 'AMEX'].includes(x.exchange) && /^[A-Z]{1,5}$/.test(x.symbol)).map(x => x.symbol) };
    return assets.list;
  }
  const gapCache = new Map();
  async function gappers(date) {
    if (gapCache.has(date)) return gapCache.get(date);
    const syms = await symbols(), d0 = new Date(date + 'T00:00:00Z'), out = [];
    const start = new Date(d0 - 40 * 864e5).toISOString(), end = new Date(+d0 + 864e5).toISOString();
    for (let i = 0; i < syms.length; i += 400) {
      let token = '';
      const daily = {};
      do {
        const j = await get(`${DATA}/v2/stocks/bars?symbols=${syms.slice(i, i + 400).join(',')}&timeframe=1Day&start=${start}&end=${end}&limit=10000&adjustment=split&feed=${feed()}${token ? '&page_token=' + token : ''}`);
        for (const [k, list] of Object.entries(j.bars || {})) (daily[k] = daily[k] || []).push(...list);
        token = j.next_page_token;
      } while (token);
      for (const [sym, list] of Object.entries(daily)) {
        const k = list.findIndex(b => etDay(Date.parse(b.t) + 12 * 3600e3) === date);
        if (k < 1) continue;
        const b = list[k], y = list[k - 1], up = b.h / y.c - 1;
        if (!(y.c >= 1 && y.c <= 20 && b.v >= 1e6 && up >= 0.3)) continue;
        const prior = list.slice(Math.max(0, k - 20), k), avg = prior.reduce((a, x) => a + x.v, 0) / (prior.length || 1);
        out.push({ sym, prevClose: y.c, gap: (b.o / y.c - 1) * 100, high: up * 100, avgVol: avg });
      }
    }
    out.sort((a, b) => b.high - a.high);
    gapCache.set(date, out); if (gapCache.size > 30) gapCache.delete(gapCache.keys().next().value);
    return out;
  }
  async function news(sym, from, to) {
    try {
      const j = await get(`${DATA}/v1beta1/news?symbols=${sym}&start=${new Date(from).toISOString()}&end=${new Date(to).toISOString()}&limit=10&include_content=false`);
      return (j.news || []).map(n => ({ t: Date.parse(n.created_at), text: n.headline, source: n.source }));
    } catch { return []; }
  }

  // one day: the previous session's regular hours for context, then the day itself from 04:00 to 16:00 New York
  async function day(mk, date, pick) {
    const M0 = MARKETS[mk]; if (!M0) throw new Error('Unknown market');
    let M = M0, extra = {};
    if (mk === 'smallcap') {
      const list = await gappers(date);
      if (!list.length) return null;
      // one of the day's top 5 gainers (or the one asked for)
      const g = (pick && list.find(x => x.sym === pick)) || list[Math.floor(Math.random() * Math.min(5, list.length))];
      M = { ...M0, sym: g.sym };
      extra = { ticker: g.sym, rank: list.indexOf(g) + 1, gainers: list.slice(0, 5).map(x => x.sym), prevClose: g.prevClose, avgVol: Math.round(g.avgVol) };
    }
    const key = mk + ':' + date + ':' + M.sym;
    if (cache.has(key)) return cache.get(key);
    const d0 = new Date(date + 'T00:00:00Z');
    const start = new Date(d0 - 6 * 864e5).toISOString(), end = new Date(+d0 + 864e5 + 6 * 3600e3).toISOString();
    const raw = await minuteBars(M.sym, start, end);
    const todays = raw.filter(b => etDay(b.t) === date && etMin(b.t) >= 240 && etMin(b.t) < 960);
    if (todays.filter(b => etMin(b.t) >= 570).length < (mk === 'smallcap' ? 150 : 300)) return null; // holiday or half day (or a thin stock): skip
    const prevDays = [...new Set(raw.map(b => etDay(b.t)).filter(x => x < date))];
    const prevDay = prevDays[prevDays.length - 1];
    const prev = prevDay ? raw.filter(b => etDay(b.t) === prevDay && etMin(b.t) >= 570 && etMin(b.t) < 960) : [];
    const conv = b => ({ time: b.t / 1000, open: +(b.o * M.mult).toFixed(2), high: +(b.h * M.mult).toFixed(2), low: +(b.l * M.mult).toFixed(2), close: +(b.c * M.mult).toFixed(2), volume: b.v });
    // 20-day trend for the ORB setup helper: the day before's close vs the average of the 20 closes before the day
    let trend = null;
    try {
      const j = await get(`${DATA}/v2/stocks/bars?symbols=${M.sym}&timeframe=1Day&start=${new Date(d0 - 45 * 864e5).toISOString()}&end=${d0.toISOString()}&limit=100&adjustment=split&feed=${feed()}`);
      const c = ((j.bars || {})[M.sym] || []).map(b => b.c);
      if (c.length >= 20) { const a = c.slice(-20).reduce((x, y) => x + y, 0) / 20, p = c[c.length - 1]; trend = { dir: p > a ? 1 : -1, prevClose: +(p * M.mult).toFixed(2), avg20: +(a * M.mult).toFixed(2) }; }
    } catch { /* trend is optional */ }
    if (mk === 'smallcap') extra.news = await news(M.sym, Date.parse(date + 'T00:00:00Z') - 20 * 3600e3, Date.parse(date + 'T21:00:00Z'));
    const res = { market: mk, name: mk === 'smallcap' ? M.sym : M.name, spread: M.spread, date, prevDate: prevDay || null, prev: prev.map(conv), bars: todays.map(conv), trend, ...extra };
    cache.set(key, res); if (cache.size > 12) cache.delete(cache.keys().next().value);
    return res;
  }

  function randomDate(first = FIRST) {
    const a = Date.parse(first + 'T12:00:00Z'), b = Date.now() - 864e5;
    for (;;) { const d = new Date(a + Math.random() * (b - a)); const w = d.getUTCDay(); if (w > 0 && w < 6) return d.toISOString().slice(0, 10); }
  }

  const readLog = () => { try { return JSON.parse(fs.readFileSync(logFile, 'utf8')); } catch { return { trades: [] }; } };

  async function handle(req, res, p, url, readBody, json) {
    if (!p.startsWith('/api/practice/')) return false;
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    try {
      if (p === '/api/practice/day') {
        const s = getSettings();
        if (!(s.alpacaKey && s.alpacaSecret)) return json(res, 400, { error: 'Practice mode uses your Alpaca price history. Add your Alpaca keys in Settings first.' }), true;
        const mk = url.searchParams.get('market') || 'us500';
        let date = url.searchParams.get('date');
        if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'Bad date' }), true;
        const pick = String(url.searchParams.get('sym') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6);
        if (date) {
          const r = await day(mk, date, pick);
          if (!r) return json(res, 404, { error: 'No full trading day on that date (weekend, holiday or half day).' }), true;
          return json(res, 200, r), true;
        }
        for (let i = 0; i < (mk === 'smallcap' ? 4 : 8); i++) { const r = await day(mk, randomDate(mk === 'smallcap' ? SC_FIRST : FIRST)); if (r) return json(res, 200, r), true; }
        return json(res, 502, { error: "Couldn't find a trading day. Try again." }), true;
      }
      if (p === '/api/practice/log') {
        const L = readLog();
        if (req.method === 'POST') {
          let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch { return json(res, 400, { error: 'Bad data' }), true; }
          if (b.add && typeof b.add === 'object') { L.trades = L.trades.filter(t => t.id !== b.add.id); L.trades.push(b.add); if (L.trades.length > 5000) L.trades = L.trades.slice(-5000); }
          if (b.note && b.note.id) { const t = L.trades.find(t => t.id === b.note.id); if (t) t.note = String(b.note.text || '').slice(0, 500); }
          if (b.remove) L.trades = L.trades.filter(t => t.id !== b.remove);
          if (b.clear === true) L.trades = [];
          await fs.promises.writeFile(logFile, JSON.stringify(L));
        }
        return json(res, 200, L), true;
      }
    } catch (e) { log('Practice: ' + e.message); return json(res, 500, { error: e.message }), true; }
    return json(res, 404, { error: 'not found' }), true;
  }
  return { handle, _test: { day, randomDate } };
}

module.exports = { startPractice, MARKETS };
