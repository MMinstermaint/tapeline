// Alpaca live feed.
//  - ALPACA_FEED=sip (Algo Trader Plus, $99/mo): real-time trades from every exchange over a websocket.
//  - ALPACA_FEED=iex (free): Alpaca allows only 30 streamed symbols, so we poll snapshots instead.
//    Good enough to test the wiring, but IEX is a small slice of volume, so rel vol and candles are rough.
const WebSocket = require('ws');

const DATA = 'https://data.alpaca.markets';
const EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'BATS']);
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fs = require('fs');
const path = require('path');
const { NO_PRICE, NO_VOL } = require('../engine');
// run fn over items, a few at a time (Alpaca allows plenty of requests per minute on the paid plan)
async function pmap(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

async function startAlpaca(engine, cfg, log = console.log, ctl = { stopped: false, sockets: [] }) {
  const H = { 'APCA-API-KEY-ID': cfg.key, 'APCA-API-SECRET-KEY': cfg.secret };
  const feed = cfg.feed === 'iex' ? 'iex' : 'sip';
  const trading = cfg.paper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';

  async function get(url, tries = 4) {
    for (let i = 0; ; i++) {
      if (ctl.stopped) throw new Error('stopped');
      let r;
      try { r = await fetch(url, { headers: H }); }
      catch (e) {
        const why = (e.cause && (e.cause.code || e.cause.message)) || e.message;
        if (i < tries) { await sleep(1000 * 2 ** i); continue; }
        throw new Error(`can't reach ${new URL(url).host} (${why}). Check your internet connection, firewall or antivirus`);
      }
      if (r.ok) return r.json();
      if (r.status === 401 || r.status === 403) throw new Error(`Alpaca rejected the keys (${r.status}). Check the key and secret, and the paper trading tick box`);
      if ((r.status === 429 || r.status >= 500) && i < tries) { await sleep(1000 * 2 ** i); continue; }
      throw new Error(`Alpaca ${r.status} on ${url.split('?')[0]}: ${(await r.text()).slice(0, 200)}`);
    }
  }

  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const cacheFile = cfg.cacheDir ? path.join(cfg.cacheDir, 'daycache.json') : null;
  let cache = {};
  try { const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); if (c.date === today && c.feed === feed) cache = c; } catch {}
  const saveCache = () => { if (!cacheFile) return; try { fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, date: today, feed })); } catch {} };

  // 1. Universe: active, tradable US stocks on the main exchanges (cached for the day)
  let syms = cache.syms;
  if (!syms) {
    log('Loading stock list from Alpaca...');
    const assets = await get(`${trading}/v2/assets?status=active&asset_class=us_equity`);
    syms = assets.filter(a => a.tradable && EXCHANGES.has(a.exchange) && /^[A-Z]{1,5}$/.test(a.symbol)).map(a => a.symbol);
    cache.syms = syms; saveCache();
  }
  log(`${syms.length} symbols. Loading snapshots...`);

  // 2. Snapshots: previous close and today's numbers so far
  const universe = [];
  async function loadSnapshots(list) {
    await pmap(chunk(list, 400), 6, async part => {
      const snap = await get(`${DATA}/v2/stocks/snapshots?symbols=${part.join(',')}&feed=${feed}`);
      for (const [sym, x] of Object.entries(snap)) {
        const isToday = x.dailyBar && x.dailyBar.t && x.dailyBar.t.slice(0, 10) === today;
        // before today's session has a daily bar (premarket), the latest daily bar IS the previous close;
        // using prevDailyBar then would compare against two sessions ago
        const prev = isToday ? (x.prevDailyBar && x.prevDailyBar.c) : (x.dailyBar && x.dailyBar.c);
        const price = (x.latestTrade && x.latestTrade.p) || (x.dailyBar && x.dailyBar.c);
        if (!prev || !price) continue;
        const ref = { prev, price };
        if (isToday) Object.assign(ref, { vol: x.dailyBar.v, hod: x.dailyBar.h, lod: x.dailyBar.l, open: x.dailyBar.o });
        if (!engine.S.has(sym) && (price < cfg.minPrice || price > cfg.maxPrice)) continue;
        engine.setRef(sym, ref);
        if (!universe.includes(sym)) universe.push(sym);
      }
    });
  }
  engine.quietUntil = Date.now() + 3 * 60e3; // no sounds until today's highs are caught up (at most 3 minutes)
  await loadSnapshots(syms);
  // Snapshots are not adjusted for splits. After a reverse split (say 1-for-18) the old close makes the
  // stock look up ~1700%, so for anything with a split-sized move, take the previous close from split-adjusted bars.
  try {
    const odd = universe.filter(sym => { const s = engine.S.get(sym); const r = s && s.price / s.prev; return r > 2.5 || r < 0.45; });
    if (odd.length) {
      const start = new Date(Date.now() - 12 * 864e5).toISOString().slice(0, 10);
      let fixed = 0;
      for (const part of chunk(odd, 200)) {
        const j = await get(`${DATA}/v2/stocks/bars?symbols=${part.join(',')}&timeframe=1Day&start=${start}&limit=10000&adjustment=split&feed=${feed}`);
        for (const [sym, bars] of Object.entries(j.bars || {})) {
          const before = bars.filter(b => b.t.slice(0, 10) < today);
          const s = engine.S.get(sym), adj = before.length && before[before.length - 1].c;
          if (s && adj && Math.abs(adj / s.prev - 1) > 0.02) { log(`${sym}: previous close corrected for a split, ${s.prev} -> ${adj}`); s.prev = adj; fixed++; }
        }
      }
      if (fixed) log(`Corrected the previous close of ${fixed} stocks for splits.`);
    }
  } catch (e) { if (e.message === 'stopped') throw e; log('Could not check for splits: ' + e.message); }
  // the scanner shows stocks from here on; everything below fills in while prices stream

  // 3. Average daily volume over the last ~20 sessions (cached for the day)
  const avgCache = cache.avg || {};
  const loadAverages = async () => {
    const need = universe.filter(sym => avgCache[sym] == null);
    for (const sym of universe) if (avgCache[sym] != null) engine.setRef(sym, { avg: avgCache[sym] });
    if (!need.length) return;
    log(`Loading 20 day average volume for ${need.length} stocks...`);
    const start = new Date(Date.now() - 35 * 864e5).toISOString().slice(0, 10);
    await pmap(chunk(need, 200), 4, async part => {
      const vols = {};
      let token = '';
      do {
        const j = await get(`${DATA}/v2/stocks/bars?symbols=${part.join(',')}&timeframe=1Day&start=${start}&limit=10000&adjustment=split&feed=${feed}${token ? '&page_token=' + token : ''}`);
        for (const [sym, bars] of Object.entries(j.bars || {})) for (const b of bars) if (b.t.slice(0, 10) !== today) (vols[sym] = vols[sym] || []).push(b.v);
        token = j.next_page_token;
      } while (token);
      for (const [sym, v] of Object.entries(vols)) { const avg = v.slice(-20).reduce((a, b) => a + b, 0) / Math.min(20, v.length); avgCache[sym] = avg; engine.setRef(sym, { avg }); }
    });
    cache.avg = avgCache; saveCache();
  };
  let newsFor = null; // set once news is ready: the last 3 days of headlines for one stock
  const background = async () => {
  await loadAverages();
  // 3a. Today's volume, high and low so far for anything moving, from 1 minute bars since 04:00 New York.
  //     Without this, volume (and so rel vol) would only count trades since the app started.
  const sessionStart = (() => {
    for (const off of ['-05:00', '-04:00']) {
      const d = new Date(`${today}T04:00:00${off}`);
      if (d.toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour12: false }).startsWith('04:00')) return d.toISOString();
    }
    return new Date(Date.now() - 6 * 3600e3).toISOString();
  })();
  const backfilled = new Set();
  const liveStart = Date.now(); // alerts before this are rebuilt from bars, after it they come live
  async function backfillToday(list) {
    await pmap(chunk(list, 100), 4, async part => {
      const agg = {}, mins = {};
      let token = '', pages = 0;
      do {
        const j = await get(`${DATA}/v2/stocks/bars?symbols=${part.join(',')}&timeframe=1Min&start=${sessionStart}&limit=10000&feed=${feed}&sort=asc${token ? '&page_token=' + token : ''}`);
        for (const [sym, bars] of Object.entries(j.bars || {})) {
          const a = agg[sym] || (agg[sym] = { v: 0, h: -Infinity, l: Infinity });
          const m = mins[sym] || (mins[sym] = []);
          for (const b of bars) { a.v += b.v; if (b.h > a.h) a.h = b.h; if (b.l < a.l) a.l = b.l; m.push({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }); }
        }
        token = j.next_page_token;
      } while (token && ++pages < 40);
      // momentum alerts from 04:00 New York, as if Tapeline had been running since then
      let past = [];
      for (const [sym, m] of Object.entries(mins)) past = past.concat(engine.pastAlerts(sym, m, liveStart));
      engine.addPast(past);
      for (const sym of part) {
        backfilled.add(sym);
        const a = agg[sym], s = engine.S.get(sym);
        if (!a || !s) continue;
        s.vol = Math.max(s.vol || 0, a.v);
        if (isFinite(a.h)) s.hod = Math.max(s.hod || 0, a.h);
        if (isFinite(a.l)) s.lod = s.lod ? Math.min(s.lod, a.l) : a.l;
      }
    });
  }
  const moving = () => universe.filter(sym => { const s = engine.S.get(sym); return s && s.price && s.prev && Math.abs(s.price / s.prev - 1) >= 0.03 && !backfilled.has(sym); });
  try {
    const m = moving();
    log(`Loading today's volume for ${m.length} moving stocks...`);
    await backfillToday(m);
    engine.quietUntil = Date.now() + 5000;
  } catch (e) { if (e.message === 'stopped') throw e; log('Could not load today\'s volume: ' + e.message); }
  // keep catching up stocks that start moving later
  const volTimer = setInterval(async () => {
    if (ctl.stopped) return clearInterval(volTimer);
    const m = moving().slice(0, 200);
    if (m.length) { try { await backfillToday(m); } catch {} }
  }, 60000);
  log('Reference data loaded. Loading the last 24 hours of news...');

  // 3b. Recent headlines, so overnight and premarket catalysts show up straight away
  let lastNews = 0; // newest headline time seen, from the stream or a lookup
  const applyNews = items => {
    for (const n of items) { const t = Date.parse(n.created_at) || 0; if (t > lastNews) lastNews = t; }
    items.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)); // newest applied last, so it wins
    for (const n of items) engine.newsItem(n.symbols || [], n.headline, Date.parse(n.created_at) || Date.now(), n.source, n.url);
  };
  async function loadNews(symbols, maxPages, startMs) {
    const start = new Date(startMs || Date.now() - 24 * 3600e3).toISOString();
    let token = '', pages = 0, items = [];
    do {
      const q = `start=${start}&limit=50&sort=desc&include_content=false${symbols ? '&symbols=' + symbols.join(',') : ''}${token ? '&page_token=' + token : ''}`;
      const j = await get(`${DATA}/v1beta1/news?${q}`);
      items = items.concat(j.news || []);
      token = j.next_page_token;
    } while (token && ++pages < maxPages);
    applyNews(items);
    return items.length;
  }
  try { log(`Loaded ${await loadNews(null, 100)} recent headlines.`); } catch (e) { if (e.message === 'stopped') throw e; log('News history unavailable: ' + e.message); }
  // every 2 minutes, look up headlines for top movers that still have none
  const newsTimer = setInterval(async () => {
    if (ctl.stopped) return clearInterval(newsTimer);
    const missing = engine.top(60).filter(r => !r.news).map(r => r.sym).slice(0, 40);
    if (missing.length) { try { await loadNews(missing, 2); } catch {} }
  }, 120000);

  // 4. News stream for every symbol (works on the free plan too)
  connect(`wss://stream.data.alpaca.markets/v1beta1/news`, { news: ['*'] }, msg => {
    if (msg.T === 'n') { const t = Date.parse(msg.created_at) || Date.now(); if (t > lastNews) lastNews = t; engine.newsItem(msg.symbols || [], msg.headline, t, msg.source, msg.url); }
  });
  // every minute, fetch anything published since the newest headline we have, so a dropped or
  // reconnecting stream (or a restart) never leaves a gap
  const sweepTimer = setInterval(async () => {
    if (ctl.stopped) return clearInterval(sweepTimer);
    try { await loadNews(null, 10, Math.max(lastNews - 5 * 60e3, Date.now() - 24 * 3600e3)); } catch {}
  }, 60000);
  newsFor = async sym => loadNews([sym], 3, Date.now() - 3 * 864e5);

  // 3c. After hours: each stock's 4pm closing price, for the scanner's After hours tab. Live prints set it
  // during the day; if Tapeline started after the close, look it up once from the last regular-hours candles.
  const tried = new Set();
  const etOffset = d => (new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' })) - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }))) / 60000;
  const closeTimer = setInterval(async () => {
    if (ctl.stopped) return clearInterval(closeTimer);
    const now = new Date(), et = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const min = et.getHours() * 60 + et.getMinutes(), day = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (day !== today || min < 961 || min >= 1200 || et.getDay() === 0 || et.getDay() === 6) return;
    const need = [...engine.S.values()].filter(s => s.price && s.prev && !s.rclose && !tried.has(s.sym)).map(s => s.sym);
    if (!need.length) return;
    const off = etOffset(now), start = new Date(Date.parse(day + 'T15:30:00Z') - off * 60e3).toISOString(), end = new Date(Date.parse(day + 'T16:00:00Z') - off * 60e3).toISOString();
    for (const part of chunk(need, 200)) {
      part.forEach(x => tried.add(x));
      try {
        let token = '', pages = 0;
        do {
          const j = await get(`${DATA}/v2/stocks/bars?symbols=${part.join(',')}&timeframe=1Min&start=${start}&end=${end}&limit=10000&feed=${feed}${token ? '&page_token=' + token : ''}`);
          for (const [sym, bars] of Object.entries(j.bars || {})) { const s = engine.S.get(sym); if (s && !s.rclose && bars.length) s.rclose = bars[bars.length - 1].c; }
          token = j.next_page_token;
        } while (token && ++pages < 10);
      } catch {}
    }
  }, 60000);

  log('All reference data loaded.');
  };

  // 5. Prices
  if (feed === 'sip') {
    connect(`wss://stream.data.alpaca.markets/v2/sip`, { trades: universe, statuses: ['*'] }, msg => {
      if (msg.T === 't') engine.trade(msg.S, msg.p, msg.s, Date.parse(msg.t), msg.c);
      else if (msg.T === 's') {
        const halted = ['H', 'P', '2', '5', '6', '7', '8'].includes(msg.sc);
        const resumed = ['T', 'Q', '3', '4'].includes(msg.sc);
        if (halted || resumed) engine.halt(msg.S, halted, msg.rc || '', Date.parse(msg.t) || Date.now());
      }
    });
  } else {
    log('IEX mode: polling snapshots every 15 seconds.');
    const poll = async () => {
      if (ctl.stopped) return;
      try {
        for (const part of chunk(universe, 400)) {
          const snap = await get(`${DATA}/v2/stocks/snapshots?symbols=${part.join(',')}&feed=iex`);
          for (const [sym, x] of Object.entries(snap)) {
            const s = engine.S.get(sym);
            if (!s || !x.latestTrade) continue;
            const dv = x.dailyBar ? Math.max(0, x.dailyBar.v - s.vol) : 0;
            engine.trade(sym, x.latestTrade.p, dv, Date.parse(x.latestTrade.t) || Date.now());
          }
        }
      } catch (e) { log('Snapshot poll failed: ' + e.message); }
      setTimeout(poll, 15000);
    };
    poll();
  }

  function connect(url, subscribe, onMsg, attempt = 0) {
    if (ctl.stopped) return;
    const ws = new WebSocket(url);
    ctl.sockets.push(ws);
    ws.on('message', raw => {
      let arr; try { arr = JSON.parse(raw); } catch { return; }
      for (const m of arr) {
        if (m.T === 'success' && m.msg === 'connected') ws.send(JSON.stringify({ action: 'auth', key: cfg.key, secret: cfg.secret }));
        else if (m.T === 'success' && m.msg === 'authenticated') {
          if (ws.wasDown || attempt > 0) { if (ctl.onReconnect) try { ctl.onReconnect(); } catch {} }
          attempt = 0;
          // large symbol lists are sent in pieces
          const lists = Object.entries(subscribe);
          for (const [k, v] of lists) for (const part of chunk(v, 1000)) ws.send(JSON.stringify({ action: 'subscribe', [k]: part }));
          log(`Streaming ${url.split('/').pop()}`);
        } else if (m.T === 'error') log(m.code === 406 ? 'Could not stream prices: Alpaca allows one live connection per account. Close Tapeline on your other device (PC app or web version), it will reconnect by itself.' : `Alpaca stream error ${m.code}: ${m.msg}`);
        else onMsg(m);
      }
    });
    ws.on('close', () => { if (ctl.stopped) return; const wait = Math.min(30000, 1000 * 2 ** attempt); log(`Stream closed, reconnecting in ${wait / 1000}s`); setTimeout(() => connect(url, subscribe, onMsg, attempt + 1), wait); });
    ws.on('error', e => log('Stream error: ' + e.message));
  }

  // averages, today's volume and news load in the background while prices stream
  background().catch(e => { if (e.message !== 'stopped') log('Background loading: ' + e.message); });

  return { name: feed === 'sip' ? 'Alpaca live' : 'Alpaca free (IEX)', clock: () => Date.now(),
    newsFor: sym => newsFor ? newsFor(sym) : Promise.resolve(0),
    // 1 minute candles from the last few days, so a chart has history from before the app started
    history: async sym => {
      const start = new Date(Date.now() - 4 * 864e5).toISOString();
      let token = '', out = [], pages = 0;
      do {
        const j = await get(`${DATA}/v2/stocks/bars?symbols=${encodeURIComponent(sym)}&timeframe=1Min&start=${start}&limit=10000&adjustment=split&feed=${feed}&sort=asc${token ? '&page_token=' + token : ''}`);
        for (const b of ((j.bars || {})[sym] || [])) out.push({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
        token = j.next_page_token;
      } while (token && ++pages < 5);
      return out;
    },
    // real 10 second candles for the time before Tapeline started, built from the individual trades
    // (Alpaca has no seconds candles), with the same rules for odd-lot and late prints as live trades
    trades10: async (sym, startMs, endMs) => {
      const out = [];
      let pend = { t: 0, v: 0 };
      let token = '', pages = 0;
      do {
        const j = await get(`${DATA}/v2/stocks/trades?symbols=${encodeURIComponent(sym)}&start=${new Date(startMs).toISOString()}&end=${new Date(endMs).toISOString()}&limit=10000&feed=${feed}&sort=asc${token ? '&page_token=' + token : ''}`);
        for (const x of ((j.trades || {})[sym] || [])) {
          const c = x.c || [], t = Math.floor(Date.parse(x.t) / 10000) * 10;
          const size = c.some(k => NO_VOL.has(k)) ? 0 : x.s, priced = !c.some(k => NO_PRICE.has(k));
          let b = out[out.length - 1];
          if (!b || b.time !== t) {
            if (b && t < b.time) continue;
            // volume from prints that can't set the price waits for the first proper trade in its 10 seconds
            if (!priced) { if (pend.t !== t) pend = { t, v: 0 }; pend.v += size; continue; }
            b = { time: t, open: x.p, high: x.p, low: x.p, close: x.p, volume: pend.t === t ? pend.v : 0 }; out.push(b);
          }
          if (priced) { if (x.p > b.high) b.high = x.p; if (x.p < b.low) b.low = x.p; b.close = x.p; }
          b.volume += size;
        }
        token = j.next_page_token;
      } while (token && ++pages < 40);
      return out;
    },
    // 15 min, 1 hour, 4 hour, daily and weekly candles, as far back as is useful for each
    historyTf: async (sym, tf) => {
      const days = { '15Min': 30, '1Hour': 120, '4Hour': 365, '1Day': 1460, '1Week': 3650 }[tf];
      if (!days) return [];
      const start = new Date(Date.now() - days * 864e5).toISOString();
      let token = '', out = [], pages = 0;
      do {
        const j = await get(`${DATA}/v2/stocks/bars?symbols=${encodeURIComponent(sym)}&timeframe=${tf}&start=${start}&limit=10000&adjustment=split&feed=${feed}&sort=asc${token ? '&page_token=' + token : ''}`);
        for (const b of ((j.bars || {})[sym] || [])) out.push({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
        token = j.next_page_token;
      } while (token && ++pages < 5);
      return out;
    },
    stop: () => { ctl.stopped = true; for (const w of ctl.sockets) { try { w.close(); } catch {} } } };
}

module.exports = { startAlpaca };
