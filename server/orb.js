// Tapeline ORB backtest: the 5 minute Opening Range Breakout on "Stocks in Play"
// (Zarattini, Barbon & Aziz), replayed on past days of real Alpaca data.
//
// Each day, using only what was known by 09:35 New York:
//  - the pool: stocks over $5 with a 14 day ATR of $0.50+ and 1M+ shares a day on average (from earlier days only)
//  - stocks in play: the 20 with the highest relative volume in the first 5 minutes
//    (that 5 minute volume / its average over the previous 14 days), at least 1x
//  - direction: a green first 5 minute candle means long above its high, a red one short below its low
//  - stop: a fraction of the 14 day ATR from the entry; otherwise the trade is held to the close
// Results are in R (profit or loss / what the trade risked), with slippage on entries and stop exits.
const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';

const offCache = new Map();
function etOff(ms) { // New York offset from UTC at this time, in ms (looked up once per hour)
  const h = Math.floor(ms / 3600e3); let off = offCache.get(h);
  if (off == null) { const d = new Date(h * 3600e3); off = Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC'); offCache.set(h, off); }
  return off;
}
const etDay = ms => new Date(ms + etOff(ms)).toISOString().slice(0, 10);
const etMin = ms => Math.floor(((ms + etOff(ms)) % 864e5) / 60e3);
const openUtc = day => { const noon = Date.parse(day + 'T12:00:00Z'); return Date.parse(day + 'T09:30:00Z') - etOff(noon); };
const slip = p => Math.max(0.01, p * 0.0002); // a cent, or 0.02% on dearer stocks, each way

function startOrb({ getSettings, log }) {
  const job = { running: false, progress: '', error: '', result: null, at: 0, tick: 0, gen: 0 };
  const H = () => { const s = getSettings(); return { 'APCA-API-KEY-ID': s.alpacaKey, 'APCA-API-SECRET-KEY': s.alpacaSecret }; };
  const feed = () => getSettings().alpacaFeed === 'iex' ? 'iex' : 'sip';
  async function get(url, tries = 4) {
    for (let i = 0; ; i++) {
      let r;
      try { r = await fetch(url, { headers: H(), signal: AbortSignal.timeout(30000) }); } catch (e) { if (i >= tries) throw new Error(`can't reach ${new URL(url).host}`); await new Promise(r => setTimeout(r, 1000 * (i + 1))); continue; }
      if ((r.status === 429 || r.status >= 500) && i < tries) { await new Promise(r => setTimeout(r, 3000 * (i + 1))); continue; }
      if (r.status === 401 || r.status === 403) throw new Error('Alpaca rejected the keys. Check them in Settings.');
      if (!r.ok) throw new Error(`Alpaca ${r.status}: ${(await r.text()).slice(0, 160)}`);
      try { return await r.json(); } catch (e) { if (i >= tries) throw new Error('Alpaca stopped sending data part-way. Try again.'); }
    }
  }
  async function bars(symbols, tf, start, end) {
    const out = {}; let token = '';
    do {
      const j = await get(`${DATA}/v2/stocks/bars?symbols=${symbols.map(encodeURIComponent).join(',')}&timeframe=${tf}&start=${start}&end=${end}&limit=10000&adjustment=split&feed=${feed()}&sort=asc${token ? '&page_token=' + token : ''}`);
      for (const [sym, list] of Object.entries(j.bars || {})) (out[sym] = out[sym] || []).push(...list.map(b => ({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v })));
      token = j.next_page_token;
    } while (token);
    return out;
  }
  // run up to n jobs at a time
  async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } })); }

  // 1. the pool of liquid stocks for each day, from daily prices.
  // Kept compact (numbers in typed arrays, one row per stock) so a year fits easily in the web version's memory.
  async function liquidPool(days, mine) {
    job.progress = 'Finding the trading days…';
    const cal = await get(`${PAPER}/v2/calendar?start=${new Date(Date.now() - (days * 1.5 + 60) * 864e5).toISOString().slice(0, 10)}&end=${etDay(Date.now() - 864e5)}`);
    const all = cal.map(d => d.date).filter(d => d < etDay(Date.now()));
    const tradeDays = all.slice(-days), warm = all.slice(-days - 14, -days); // 14 days before, for the opening volume average
    job.progress = 'Loading the list of stocks…';
    const assets = await get(`${PAPER}/v2/assets?status=active&asset_class=us_equity`);
    const syms = assets.filter(a => a.tradable && ['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'BATS'].includes(a.exchange) && /^[A-Z]{1,5}$/.test(a.symbol)).map(a => a.symbol);
    const start = new Date(Date.parse(warm[0] || tradeDays[0]) - 45 * 864e5).toISOString().slice(0, 10), end = tradeDays[tradeDays.length - 1] + 'T23:59:59Z';
    const dayIx = new Map(tradeDays.map((d, i) => [d, i]));
    const rows = []; // { sym, atr: Float32Array(days), prev: Float32Array(days) }; atr 0 = not in the pool that day
    for (let i = 0; i < syms.length; i += 300) {
      if (!mine()) return null;
      job.progress = `Daily prices for all stocks: ${Math.min(100, Math.round(i / syms.length * 100))}%`; job.tick = Date.now();
      const daily = await bars(syms.slice(i, i + 300), '1Day', start, end);
      for (const [sym, list] of Object.entries(daily)) {
        let row = null;
        for (let k = 20; k < list.length; k++) {
          const di = dayIx.get(etDay(list[k].time * 1000 + 12 * 3600e3)); if (di == null) continue;
          const prev = list[k - 1].close; if (!(prev > 5)) continue;
          let tr = 0, v = 0;
          for (let j = k - 14; j < k; j++) tr += Math.max(list[j].high, list[j - 1].close) - Math.min(list[j].low, list[j - 1].close);
          for (let j = k - 20; j < k; j++) v += list[j].volume;
          const atr = tr / 14;
          if (atr >= 0.5 && v / 20 >= 1e6) {
            if (!row) { row = { sym, atr: new Float32Array(tradeDays.length), prev: new Float32Array(tradeDays.length) }; rows.push(row); }
            row.atr[di] = atr; row.prev[di] = prev;
          }
        }
      }
    }
    return { tradeDays, warm, rows };
  }

  // 2. one day's first 5 minute candle for every stock in the pool (fetched 200 stocks a request)
  async function openingBars(day, syms) {
    const t = openUtc(day), out = new Map(), chunks = [];
    for (let i = 0; i < syms.length; i += 200) chunks.push(syms.slice(i, i + 200));
    await pool(chunks, 6, async list => {
      const b = await bars(list, '5Min', new Date(t).toISOString(), new Date(t + 60e3).toISOString());
      for (const [sym, arr] of Object.entries(b)) { const x = arr.find(z => z.time * 1000 === t); if (x) out.set(sym, x); }
    });
    return out;
  }

  // 3. replay one trade on 1 minute bars from 09:35 to the close
  function replay(one, pick, k, withSlip) {
    const long = pick.dir > 0, risk = k * pick.atr;
    let entry = null, stop = null, inAt = null;
    for (let i = 0; i < one.length; i++) {
      const b = one[i];
      if (entry == null) {
        if (long ? b.high >= pick.orh : b.low <= pick.orl) {
          const px = long ? Math.max(pick.orh, b.open) : Math.min(pick.orl, b.open);
          entry = long ? px + (withSlip ? slip(px) : 0) : px - (withSlip ? slip(px) : 0);
          stop = long ? entry - risk : entry + risk; inAt = b.time;
          // the bar it filled in also hit the stop: counted as stopped (the cautious choice)
          if (long ? b.low <= stop : b.high >= stop) return out(long ? stop - (withSlip ? slip(stop) : 0) : stop + (withSlip ? slip(stop) : 0), b.time, 'stop');
        }
        continue;
      }
      if (long ? b.low <= stop : b.high >= stop) {
        const px = long ? Math.min(stop, b.open) : Math.max(stop, b.open);
        return out(long ? px - (withSlip ? slip(px) : 0) : px + (withSlip ? slip(px) : 0), b.time, 'stop');
      }
    }
    if (entry == null) return null; // never broke out
    const last = one[one.length - 1];
    return out(long ? last.close - (withSlip ? slip(last.close) : 0) : last.close + (withSlip ? slip(last.close) : 0), last.time, 'close');
    function out(px, t, how) { const pnl = long ? px - entry : entry - px; return { day: pick.day, sym: pick.sym, side: long ? 'long' : 'short', t: inAt * 1000, entry, stop, exit: px, r: pnl / risk, how, rv: pick.rv, price: pick.prev, atrPct: pick.atr / pick.prev * 100, mins: Math.round((t - inAt) / 60) }; }
  }

  const VARIANTS = [
    { k: 0.10, side: 'both', top: 20, slip: true, main: true },
    { k: 0.10, side: 'both', top: 20, slip: false },
    { k: 0.10, side: 'long', top: 20, slip: true },
    { k: 0.05, side: 'both', top: 20, slip: true },
    { k: 0.20, side: 'both', top: 20, slip: true },
    { k: 0.50, side: 'both', top: 20, slip: true },
    { k: 0.10, side: 'both', top: 10, slip: true },
  ];
  function stats(list) {
    const n = list.length, w = list.filter(t => t.r > 0), l = list.filter(t => t.r <= 0);
    const gw = w.reduce((a, t) => a + t.r, 0), gl = -l.reduce((a, t) => a + t.r, 0), tot = gw - gl;
    return { n, win: n ? w.length / n : null, avgR: n ? tot / n : null, totalR: tot, pf: gl > 0 ? gw / gl : (gw > 0 ? 99 : null), avgWin: w.length ? gw / w.length : null, avgLoss: l.length ? -gl / l.length : null, best: n ? Math.max(...list.map(t => t.r)) : null };
  }
  const bucket = (list, key, edges, label) => edges.slice(0, -1).map((lo, i) => { const hi = edges[i + 1]; return { label: label(lo, hi), ...stats(list.filter(t => t[key] >= lo && t[key] < hi)) }; });

  async function run(opts) {
    const days = Math.min(250, Math.max(10, +opts.days || 250));
    const gen = ++job.gen, mine = () => gen === job.gen;
    Object.assign(job, { running: true, error: '', result: null, at: Date.now(), tick: Date.now() });
    try {
      const P = await liquidPool(days, mine); if (!P) return;
      const { tradeDays, warm, rows } = P, allDays = warm.concat(tradeDays), syms = rows.map(r => r.sym);
      const vol = rows.map(() => new Float32Array(allDays.length)); // opening 5 minute volume, per stock per day
      const results = VARIANTS.map(v => ({ ...v, trades: [] }));
      let inPlay = 0;
      // day by day, in order: the first 5 minutes of every pool stock, then that day's stocks in play and their trades
      for (let d = 0; d < allDays.length; d++) {
        if (!mine()) return;
        const day = allDays[d], ob = await openingBars(day, syms), ti = d - warm.length;
        rows.forEach((r, i) => { const b = ob.get(r.sym); if (b) vol[i][d] = b.volume; });
        if (ti >= 0) {
          const picks = [];
          rows.forEach((r, i) => {
            if (!(r.atr[ti] > 0)) return;
            const b = ob.get(r.sym); if (!b) return;
            let sum = 0, n = 0; for (let k = Math.max(0, d - 14); k < d; k++) if (vol[i][k] > 0) { sum += vol[i][k]; n++; }
            if (n < 7) return;
            const rv = b.volume / (sum / n), dir = b.close > b.open ? 1 : b.close < b.open ? -1 : 0;
            if (rv >= 1 && dir) picks.push({ day, sym: r.sym, rv, dir, orh: b.high, orl: b.low, atr: r.atr[ti], prev: r.prev[ti] });
          });
          picks.sort((a, b) => b.rv - a.rv);
          const top = picks.slice(0, 20);
          if (top.length) {
            inPlay += top.length;
            const t = openUtc(day);
            const m1 = await bars(top.map(p => p.sym), '1Min', new Date(t + 5 * 60e3).toISOString(), new Date(t + 390 * 60e3 - 1000).toISOString());
            top.forEach((p, rank) => {
              const one = (m1[p.sym] || []).filter(b => etDay(b.time * 1000) === day && etMin(b.time * 1000) >= 575 && etMin(b.time * 1000) < 960);
              if (one.length < 30) return;
              for (const r of results) {
                if (rank >= r.top || (r.side === 'long' && p.dir < 0)) continue;
                const x = replay(one, p, r.k, r.slip); if (x) r.trades.push(x);
              }
            });
          }
        }
        job.progress = ti < 0 ? `Warming up: ${d + 1} of ${warm.length} days` : `Testing day by day: ${ti + 1} of ${tradeDays.length} done`; job.tick = Date.now();
      }
      if (!mine()) return;
      for (const r of results) Object.assign(r, stats(r.trades));
      const main = results.find(r => r.main), t = main.trades;
      job.result = {
        days: tradeDays.length, from: tradeDays[0], to: tradeDays[tradeDays.length - 1], pool: rows.length, inPlay,
        variants: results.map(({ trades, ...r }) => r),
        bySide: ['long', 'short'].map(s => ({ label: s === 'long' ? 'Long (green first candle)' : 'Short (red first candle)', ...stats(t.filter(x => x.side === s)) })),
        byPrice: bucket(t, 'price', [5, 10, 20, 50, 100, 1e9], (lo, hi) => hi > 1e8 ? `$${lo}+` : `$${lo}–$${hi}`),
        byRv: bucket(t, 'rv', [1, 2, 3, 5, 10, 1e9], (lo, hi) => hi > 1e8 ? `${lo}x+` : `${lo}–${hi}x`),
        byMonth: [...new Set(t.map(x => x.day.slice(0, 7)))].sort().map(mo => ({ label: mo, ...stats(t.filter(x => x.day.startsWith(mo))) })),
        trades: t.slice().sort((a, b) => b.t - a.t).slice(0, 200),
      };
      job.progress = 'Done';
      log(`ORB backtest finished: ${tradeDays.length} days, pool ${rows.length}, ${main.n} trades ${main.totalR.toFixed(1)}R`);
    } catch (e) { if (mine()) { job.error = e.message; job.progress = ''; } log('ORB backtest failed: ' + e.message); }
    finally { if (mine()) job.running = false; }
  }

  async function handle(req, res, p, readBody, json) {
    if (p !== '/api/bot/orb') return false;
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    if (req.method === 'POST') {
      const s = getSettings();
      if (!(s.alpacaKey && s.alpacaSecret)) { json(res, 400, { error: 'Add your Alpaca keys in Settings first.' }); return true; }
      if (job.running && Date.now() - job.tick < 10 * 60e3) { json(res, 409, { error: 'An ORB backtest is already running.' }); return true; }
      let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
      run(b);
    }
    json(res, 200, { running: job.running, progress: job.progress, error: job.error, result: job.result, at: job.at });
    return true;
  }
  return { handle };
}

module.exports = { startOrb };
