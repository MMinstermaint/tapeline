// Float data from Financial Modeling Prep (free key: 250 calls a day).
// 1. Once a day it tries the bulk "all companies" list, which fills every float in a few calls.
// 2. If the bulk list isn't available on the key's plan, it looks up stocks one at a time,
//    starting with whatever is on screen or alerting. Results are cached on disk for a week.
const fs = require('fs');
const path = require('path');

function startFloat(engine, getKey, dataDir, log = console.log) {
  const file = path.join(dataDir, 'floats.json');
  const metaFile = path.join(dataDir, 'floats-meta.json');
  let cache = {}, meta = {};
  try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch {}
  const WEEK = 7 * 864e5, DAY = 864e5;
  const state = { status: 'Waiting for an FMP key', count: 0 };
  const apply = () => { let n = 0; for (const [sym, v] of Object.entries(cache)) if (v.float && Date.now() - v.at < WEEK && engine.S.has(sym)) { engine.setRef(sym, { float: v.float }); n++; } return n; };
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(cache)); fs.writeFileSync(metaFile, JSON.stringify(meta)); } catch {} };
  const floatOf = x => x && (x.floatShares || x.float || x.outstandingShares || null);

  async function fmp(pathAndQuery, key) {
    const r = await fetch(`https://financialmodelingprep.com/stable/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}apikey=${encodeURIComponent(key)}`);
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    if (!r.ok || (j && !Array.isArray(j) && (j['Error Message'] || j.error || j.message))) {
      const why = (j && (j['Error Message'] || j.error || j.message)) || text.slice(0, 120) || ('HTTP ' + r.status);
      const err = new Error(`FMP ${r.status}: ${why}`); err.status = r.status; throw err;
    }
    return Array.isArray(j) ? j : [];
  }

  let bulkTried = '', bulkOk = false, backoffUntil = 0;
  async function bulk(key) {
    let total = 0;
    for (let page = 0; page < 40; page++) {
      const rows = await fmp(`shares-float-all?page=${page}&limit=5000`, key);
      for (const x of rows) { const f = floatOf(x); if (x.symbol && f) { cache[x.symbol] = { float: f, at: Date.now() }; total++; } }
      if (rows.length < 5000) break;
    }
    return total;
  }

  const queue = new Set();
  engine.on('alert', a => { const c = cache[a.sym]; if (!c || Date.now() - c.at > WEEK) queue.add(a.sym); });
  const loaded = () => [...engine.S.values()].filter(s => s.float).length;

  setInterval(async () => {
    const key = getKey();
    if (!key) { state.status = 'No FMP key set, so the float column stays blank'; return; }
    if (Date.now() < backoffUntil) return;
    if (!engine.S.size) return; // wait for the stock list to load

    // once a day: bulk list
    const today = new Date().toISOString().slice(0, 10);
    if (bulkTried !== today + key) {
      bulkTried = today + key;
      if (meta.bulkDay === today && meta.bulkKey === key.slice(-4)) { bulkOk = true; state.status = `Float loaded for ${apply()} stocks`; log(state.status); return; }
      try {
        state.status = 'Loading float for all stocks...'; log(state.status);
        const n = await bulk(key);
        if (n > 1000) { bulkOk = true; meta = { bulkDay: today, bulkKey: key.slice(-4) }; save(); state.status = `Float loaded for ${apply()} stocks`; log(state.status); return; }
        log(`Bulk float list returned ${n} rows, switching to one-by-one lookups.`);
      } catch (e) {
        log(`Bulk float list not available (${e.message}). Using one-by-one lookups.`);
        if (e.status === 401) { state.status = 'FMP rejected the key. Check it in Settings'; backoffUntil = Date.now() + 10 * 60e3; bulkTried = ''; return; }
      }
    }
    if (bulkOk) { apply(); return; }

    // one at a time: on-screen movers first
    for (const r of engine.top(60)) { const c = cache[r.sym]; if (r.float == null && c && c.float) { engine.setRef(r.sym, { float: c.float }); continue; } if (r.float == null && (!c || (c.float == null && Date.now() - c.at > DAY))) queue.add(r.sym); }
    const sym = queue.values().next().value;
    if (!sym) return;
    queue.delete(sym);
    try {
      const rows = await fmp(`shares-float?symbol=${encodeURIComponent(sym)}`, key);
      const f = floatOf(rows[0]);
      cache[sym] = { float: f, at: Date.now() };
      if (f) engine.setRef(sym, { float: f });
      save();
      state.status = `Float found for ${loaded()} stocks (looking up one at a time)`;
    } catch (e) {
      log(`Float lookup for ${sym} failed: ${e.message}`);
      state.status = 'Float lookups failing: ' + e.message;
      queue.add(sym);
      backoffUntil = Date.now() + (e.status === 429 ? 30 * 60e3 : 60e3); // daily limit hit: wait 30 min
    }
  }, 2000);

  return state;
}

module.exports = { startFloat };
