// Float data, from two places:
//  1. SEC filings (free, no key): the shares outstanding each company reports on the cover of its
//     latest 10-K/10-Q/20-F. For small caps this is close to the float (a little higher, since it
//     includes insiders). Loaded for every stock once a day in a handful of calls.
//  2. Financial Modeling Prep (optional key): the true float. Its free plan only covers about
//     90 large stocks, so on that plan the SEC number is what most small caps show.
// Results are cached on disk.
const fs = require('fs');
const path = require('path');

// SEC asks automated tools to say who they are as "Name contact-email"; this is a generic app address, not the user's
const GH_SHARES = 'https://raw.githubusercontent.com/MMinstermaint/tapeline/data/shares.json';
const SEC_UA = 'Tapeline-Scanner tapeline-scanner@users.noreply.github.com';

function startFloat(engine, getKey, dataDir, log = console.log, enabled = () => true) {
  const file = path.join(dataDir, 'floats.json');
  const metaFile = path.join(dataDir, 'floats-meta.json');
  const secFile = path.join(dataDir, 'sec-shares.json');
  let cache = {}, meta = {}, sec = { day: '', shares: {}, cik: {} };
  try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch {}
  try { sec = Object.assign(sec, JSON.parse(fs.readFileSync(secFile, 'utf8'))); } catch {}
  const WEEK = 7 * 864e5, DAY = 864e5;
  const state = { status: 'Loading...', count: 0 };
  const fmpState = { msg: '', premium: 0 };
  let secMsg = '';
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(cache)); fs.writeFileSync(metaFile, JSON.stringify(meta)); } catch {} };
  const saveSec = () => { try { fs.writeFileSync(secFile, JSON.stringify(sec)); } catch {} };
  const floatOf = x => x && (x.floatShares || x.float || x.outstandingShares || null);
  const fmpFloat = sym => { const v = cache[sym]; return v && v.float && Date.now() - v.at < WEEK ? v.float : null; };

  // put the best number we have on every stock: FMP's float first, SEC shares outstanding otherwise
  function apply() {
    let f = 0, o = 0;
    for (const s of engine.S.values()) {
      const a = fmpFloat(s.sym), b = sec.shares[s.sym];
      if (a) { if (s.float !== a) engine.setRef(s.sym, { float: a }); f++; }
      else if (b) { if (s.float !== b.v) engine.setRef(s.sym, { float: b.v }); o++; }
    }
    const parts = [];
    if (f) parts.push(`float for ${f} stocks from FMP`);
    if (o) parts.push(`shares outstanding from SEC filings for ${o} stocks`);
    state.status = (parts.length ? 'Showing ' + parts.join(', ') + '.' : 'No float data yet.') + (secMsg ? ' ' + secMsg : '') + (fmpState.msg ? ' ' + fmpState.msg : '');
    state.count = f + o;
  }

  // ---------- SEC ----------
  async function secGet(url) {
    const r = await fetch(url, { headers: { 'User-Agent': SEC_UA, 'Accept': 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (r.status === 404) return null;
    if (!r.ok) { const e = new Error('SEC ' + r.status); e.status = r.status; throw e; }
    return r.json();
  }
  let secBusy = false, secFailUntil = 0;
  async function loadSec() {
    const today = new Date().toISOString().slice(0, 10);
    if (secBusy || sec.day === today || Date.now() < secFailUntil) return;
    secBusy = true;
    // 1. the daily file Tapeline's GitHub builds from SEC filings (works from any server)
    try {
      const r = await fetch(GH_SHARES, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error('GitHub ' + r.status);
      const j = await r.json();
      const shares = {};
      for (const [t, [v, end]] of Object.entries(j.shares || {})) shares[t] = { v, end };
      if (Object.keys(shares).length < 1000) throw new Error('file too small');
      sec = { day: today, shares, cik: sec.cik || {} };
      saveSec(); secMsg = ''; secBusy = false;
      log(`Shares outstanding (SEC filings, ${j.date}) loaded for ${Object.keys(shares).length} tickers.`);
      return;
    } catch (e) { log('Daily shares file unavailable (' + e.message + '), asking SEC directly.'); }
    // 2. straight from SEC (some cloud servers get refused)
    try {
      const tick = await secGet('https://www.sec.gov/files/company_tickers.json');
      const cikOf = {}, symsOf = {};
      for (const x of Object.values(tick || {})) {
        const t = String(x.ticker || '').toUpperCase().replace('-', '.');
        cikOf[t] = x.cik_str; (symsOf[x.cik_str] = symsOf[x.cik_str] || []).push(t);
      }
      // the latest reported number for each company, from the last six quarters
      const best = {};
      const d = new Date();
      for (let i = 0; i < 6; i++) {
        const q = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3 * i, 1));
        const frame = `CY${q.getUTCFullYear()}Q${Math.floor(q.getUTCMonth() / 3) + 1}I`;
        let j = null;
        try { j = await secGet(`https://data.sec.gov/api/xbrl/frames/dei/EntityCommonStockSharesOutstanding/shares/${frame}.json`); }
        catch (e) { if (e.status === 403) throw e; }
        for (const r of (j && j.data) || []) {
          const prev = best[r.cik];
          if (r.val > 0 && (!prev || r.end > prev.end)) best[r.cik] = { v: r.val, end: r.end };
        }
        await new Promise(r => setTimeout(r, 200));
      }
      const shares = {};
      for (const [cik, b] of Object.entries(best)) for (const t of symsOf[cik] || []) shares[t] = b;
      sec = { day: today, shares, cik: cikOf };
      saveSec();
      secMsg = '';
      log(`Shares outstanding loaded from SEC filings for ${Object.keys(shares).length} tickers.`);
    } catch (e) {
      secMsg = `Share counts unavailable right now (${e.message}), will retry.`;
      log('Could not load shares outstanding from SEC: ' + e.message);
      secFailUntil = Date.now() + 30 * 60e3;
    } finally { secBusy = false; }
  }
  // stocks on screen that the quarterly lists missed: ask SEC for that company directly
  const secTried = new Set();
  async function secOne(sym) {
    secTried.add(sym);
    const cik = sec.cik && sec.cik[sym];
    if (!cik) return;
    try {
      const j = await secGet(`https://data.sec.gov/api/xbrl/companyconcept/CIK${String(cik).padStart(10, '0')}/dei/EntityCommonStockSharesOutstanding.json`);
      const vals = ((j && j.units && j.units.shares) || []).filter(x => x.val > 0).sort((a, b) => (a.end < b.end ? 1 : -1));
      if (vals[0]) { sec.shares[sym] = { v: vals[0].val, end: vals[0].end }; saveSec(); }
    } catch {}
  }

  // ---------- FMP ----------
  async function fmp(pathAndQuery, key) {
    const r = await fetch(`https://financialmodelingprep.com/stable/${pathAndQuery}${pathAndQuery.includes('?') ? '&' : '?'}apikey=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch {}
    if (!r.ok || (j && !Array.isArray(j) && (j['Error Message'] || j.error || j.message))) {
      const why = (j && (j['Error Message'] || j.error || j.message)) || text.slice(0, 120) || ('HTTP ' + r.status);
      const err = new Error(`FMP ${r.status}: ${why}`); err.status = r.status;
      err.premium = r.status === 402 || /premium|subscription|upgrade|not available under/i.test(why);
      throw err;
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

  async function fmpStep(key) {
    if (Date.now() < backoffUntil) return;
    const today = new Date().toISOString().slice(0, 10);
    if (bulkTried !== today + key) {
      bulkTried = today + key;
      if (meta.bulkDay === today && meta.bulkKey === key.slice(-4)) { bulkOk = true; return; }
      try {
        log('Loading float for all stocks from FMP...');
        const n = await bulk(key);
        if (n > 1000) { bulkOk = true; meta = { bulkDay: today, bulkKey: key.slice(-4) }; save(); log(`FMP float loaded for ${n} stocks`); return; }
        log(`FMP bulk float list returned ${n} rows (free plan), looking up movers one at a time.`);
      } catch (e) {
        log(`FMP bulk float list not available (${e.message}). Looking up movers one at a time.`);
        if (e.status === 401) { fmpState.msg = 'FMP rejected your key, check it in Settings.'; backoffUntil = Date.now() + 10 * 60e3; bulkTried = ''; return; }
      }
    }
    if (bulkOk) return;
    for (const r of engine.top(60)) { const c = cache[r.sym]; if (!c || (c.float == null && Date.now() - c.at > DAY)) queue.add(r.sym); }
    const sym = queue.values().next().value;
    if (!sym) return;
    queue.delete(sym);
    try {
      const rows = await fmp(`shares-float?symbol=${encodeURIComponent(sym)}`, key);
      cache[sym] = { float: floatOf(rows[0]), at: Date.now() };
      save();
    } catch (e) {
      if (e.premium) {
        // the free plan doesn't cover this stock: remember that for a day and move on
        cache[sym] = { float: null, at: Date.now() }; save();
        if (++fmpState.premium >= 3) fmpState.msg = 'Your FMP plan only covers large stocks, so small caps use the SEC number.';
        return;
      }
      log(`FMP float lookup for ${sym} failed: ${e.message}`);
      if (e.status === 401) fmpState.msg = 'FMP rejected your key, check it in Settings.';
      queue.add(sym);
      backoffUntil = Date.now() + (e.status === 429 ? 30 * 60e3 : 60e3); // daily limit hit: wait 30 min
    }
  }

  let busy = false;
  setInterval(async () => {
    if (busy || !enabled() || !engine.S.size) return; // wait for the stock list to load
    busy = true;
    try {
      await loadSec();
      // one direct SEC lookup per tick for an on-screen stock with no number yet
      const miss = engine.top(60).find(r => !fmpFloat(r.sym) && !sec.shares[r.sym] && !secTried.has(r.sym));
      if (miss) await secOne(miss.sym);
      apply();
    } catch (e) { log('Float: ' + e.message); }
    finally { busy = false; }
  }, 2000);
  // FMP on its own timer, so a slow, rejected or limited key can never hold up the SEC numbers
  let fmpBusy = false;
  setInterval(async () => {
    if (fmpBusy || !enabled() || !engine.S.size) return;
    const key = getKey();
    if (!key) { fmpState.msg = ''; return; }
    fmpBusy = true;
    try { await fmpStep(key); apply(); } catch (e) { log('FMP float: ' + e.message); }
    finally { fmpBusy = false; }
  }, 2000);

  return state;
}

module.exports = { startFloat };
