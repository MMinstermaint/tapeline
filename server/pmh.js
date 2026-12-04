// Tapeline backtest: "Pre-market high breakout" (SMB Capital, "The Only Opening Momentum Strategy I'd Trade",
// youtube CAAIzHsKsYM). Its own strategy, kept apart from the 9 EMA / VWAP bot: nothing here reads or changes
// the bot's settings.
//
// The rules, as the video gives them:
//  - gate (known at 09:30 New York): the stock opens above yesterday's close AND above yesterday's high
//  - trigger: a 2 minute candle CLOSES above the pre-market high (04:00-09:30), on big volume
//    (here: that candle's volume is 3x+ a normal 2 minutes, normal = 20 day average daily volume / 195)
//  - filter 1: no breakout wick (the candle is green and its upper wick is no more than half its body)
//  - filter 2: a catalyst (news since yesterday's close, or a technical one: opening above its 60 day high)
//  - filter 3: room overhead (no daily high from the last 120 days within 4% above the entry)
//  - filter 4: market strength (SPY closed yesterday above its 10 and 20 day averages)
//  - entry: the close of the breakout candle (plus 0.1% slippage); stop: just under the breakout candle's low
//  - exits: a 2 minute close back below the pre-market high; trim half into strength (here at +2R), then
//    trail the rest out on the first 2 minute close below the 9 EMA; anything left is sold at 15:55
// Stocks: each day the 25 biggest gappers ($1+, 300K+ shares a day), picked only from what was known at the open.
// Results are in R (profit or loss / what the trade risked) and in $ for a $1,000 position per trade.
const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';
const SLIP = 0.001;

const offCache = new Map();
function etOff(ms) {
  const h = Math.floor(ms / 3600e3); let off = offCache.get(h);
  if (off == null) { const d = new Date(h * 3600e3); off = Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC'); offCache.set(h, off); }
  return off;
}
const etDay = ms => new Date(ms + etOff(ms)).toISOString().slice(0, 10);
const etMin = ms => Math.floor(((ms + etOff(ms)) % 864e5) / 60e3);
const openUtc = day => { const noon = Date.parse(day + 'T12:00:00Z'); return Date.parse(day + 'T09:30:00Z') - etOff(noon); };

// The tests. 'main' is the video's rules as written; the others each change one thing.
const VARIANTS = [
  { id: 'video', name: 'Video rules (gate + all 4 filters)', main: true },
  { id: 'noNews', name: 'Video rules, no catalyst filter', catalyst: false },
  { id: 'noMkt', name: 'Video rules, no market (SPY) filter', market: false },
  { id: 'noRoom', name: 'Video rules, no room-overhead filter', room: false },
  { id: 'noWick', name: 'Video rules, no wick filter', wick: false },
  { id: 'vol0', name: 'Video rules, no volume rule', volX: 0 },
  { id: 'noGate', name: 'Video rules, without the gate (any gapper)', gate: false },
  { id: 'bare', name: 'Just the gate + a close above the pre-market high (no filters)', catalyst: false, market: false, room: false, wick: false, volX: 0 },
  { id: 'rr3', name: 'Video rules, fixed 3:1 target instead of trim + trail', exit: 'rr3' },
  { id: 'ema', name: 'Video rules, no trim: trail it all on the 9 EMA', exit: 'ema' },
  { id: 'by10', name: 'Video rules, breakouts by 10:00 New York only', endMin: 600 },
  { id: 'bare10', name: 'No filters, breakouts by 10:00 New York only', catalyst: false, market: false, room: false, wick: false, volX: 0, endMin: 600 },
].map(v => ({ gate: true, catalyst: true, market: true, room: true, wick: true, volX: 3, exit: 'trim', endMin: 630, ...v }));

function startPmh({ getSettings, log }) {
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
  // which of these stocks had a headline between two times (Alpaca's news archive)
  async function newsFor(symbols, start, end) {
    const hit = new Set(); let token = '', pages = 0;
    do {
      const j = await get(`${DATA}/v1beta1/news?symbols=${symbols.map(encodeURIComponent).join(',')}&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}&limit=50&include_content=false${token ? '&page_token=' + token : ''}`);
      for (const n of j.news || []) for (const s of n.symbols || []) hit.add(s);
      token = j.next_page_token;
    } while (token && ++pages < 10);
    return hit;
  }

  // 1. the days, SPY's trend, and each day's biggest gappers (all from daily prices known at the open)
  async function universe(days, mine) {
    job.progress = 'Finding the trading days…';
    const cal = await get(`${PAPER}/v2/calendar?start=${new Date(Date.now() - (days * 1.5 + 20) * 864e5).toISOString().slice(0, 10)}&end=${etDay(Date.now() - 864e5)}`);
    const all = cal.map(d => d.date).filter(d => d < etDay(Date.now()));
    const tradeDays = all.slice(-days), prevDay = new Map(all.map((d, i) => [d, all[i - 1]]));
    const start = new Date(Date.parse(tradeDays[0]) - 190 * 864e5).toISOString().slice(0, 10), end = tradeDays[tradeDays.length - 1] + 'T23:59:59Z';
    const dayOf = b => etDay(b.time * 1000 + 12 * 3600e3);
    // SPY above its 10 and 20 day averages at yesterday's close
    const spy = (await bars(['SPY'], '1Day', start, end)).SPY || [], spyOk = {};
    for (let k = 21; k < spy.length; k++) {
      const c = spy.slice(k - 20, k).map(b => b.close), last = c[19];
      const sma = n => c.slice(-n).reduce((a, x) => a + x, 0) / n;
      spyOk[dayOf(spy[k])] = last > sma(10) && last > sma(20);
    }
    job.progress = 'Loading the list of stocks…';
    const assets = await get(`${PAPER}/v2/assets?status=active&asset_class=us_equity`);
    const syms = assets.filter(a => a.tradable && ['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'BATS'].includes(a.exchange) && /^[A-Z]{1,5}$/.test(a.symbol)).map(a => a.symbol);
    const picks = {}; for (const d of tradeDays) picks[d] = [];
    for (let i = 0; i < syms.length; i += 300) {
      if (!mine()) return null;
      job.progress = `Daily prices for all stocks: ${Math.min(100, Math.round(i / syms.length * 100))}%`; job.tick = Date.now();
      const daily = await bars(syms.slice(i, i + 300), '1Day', start, end);
      for (const [sym, list] of Object.entries(daily)) {
        for (let k = 21; k < list.length; k++) {
          const day = dayOf(list[k]); if (!picks[day]) continue;
          const y = list[k - 1], open = list[k].open, gap = (open / y.close - 1) * 100;
          if (!(open >= 1 && gap >= 2)) continue;
          let v = 0; for (let j = k - 20; j < k; j++) v += list[j].volume;
          if (v / 20 < 300e3) continue;
          let h60 = 0; for (let j = Math.max(0, k - 60); j < k; j++) h60 = Math.max(h60, list[j].high);
          // earlier daily highs above today's open (the only ones that can be overhead resistance)
          const highs = []; for (let j = Math.max(0, k - 120); j < k; j++) if (list[j].high > open) highs.push(list[j].high);
          picks[day].push({ sym, gap, open, prev: y.close, prevHigh: y.high, gate: open > y.close && open > y.high, avgVol: v / 20, h60, highs });
        }
      }
      for (const d of tradeDays) if (picks[d].length > 80) picks[d] = picks[d].sort((a, b) => b.gap - a.gap).slice(0, 25);
    }
    for (const d of tradeDays) picks[d] = picks[d].sort((a, b) => b.gap - a.gap).slice(0, 25);
    return { tradeDays, prevDay, picks, spyOk };
  }

  // 2. one stock's day: 2 minute candles (from 04:00, so the 9 EMA is warmed up), the pre-market high,
  // then every breakout candle the variant would take, and the trade it leads to
  function prepare(one, day) {
    const own = one.filter(b => etDay(b.time * 1000) === day);
    const pre = own.filter(b => etMin(b.time * 1000) < 570), reg = own.filter(b => { const m = etMin(b.time * 1000); return m >= 570 && m < 960; });
    if (!pre.length || reg.length < 30) return null;
    const pmh = Math.max(...pre.map(b => b.high)), preVol = pre.reduce((a, b) => a + b.volume, 0);
    const c2 = []; let e = null;
    for (const b of own) {
      const m = etMin(b.time * 1000); if (m >= 960) break;
      const t = Math.floor(b.time / 120) * 120, last = c2[c2.length - 1];
      if (last && last.time === t) { last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close; last.volume += b.volume; last.end = b.time; }
      else c2.push({ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, end: b.time });
    }
    for (const c of c2) { e = e == null ? c.close : e + (c.close - e) * 0.2; c.ema = e; c.min = etMin(c.time * 1000); }
    return { pmh, preVol, c2, reg, dayOpen: reg[0].open };
  }

  function trade(S, p, v, ctx) {
    const { pmh, c2, reg } = S, normal2 = p.avgVol / 195;
    const first = c2.findIndex(c => c.min >= 570);
    for (let k = first; k < c2.length; k++) {
      const c = c2[k]; if (c.min >= v.endMin) break;
      const prevClose = k === first ? S.dayOpen : c2[k - 1].close;
      if (!(c.close > pmh && prevClose <= pmh)) continue; // a fresh close above the pre-market high
      const body = c.close - c.open, wick = c.high - Math.max(c.open, c.close), volX = c.volume / normal2;
      if (v.wick && !(body > 0 && wick <= body / 2)) continue;
      if (v.volX && volX < v.volX) continue;
      const entry = c.close * (1 + SLIP), stop0 = c.low - 0.01, R = entry - stop0;
      if (!(R > 0) || R / entry > 0.10) continue; // stop more than 10% away: skipped (the video's are 2.5-5%)
      if (v.room && p.highs.some(h => h > entry && h <= entry * 1.04)) continue;
      // replay the trade on 1 minute bars after the breakout candle closed
      let held = 1, pnl = 0, stop = stop0, trimmed = false, how = '', exitT = null, mfe = entry;
      const out = (px, t, why) => { pnl += held * (px - entry); held = 0; exitT = t; how = (trimmed ? 'half at +2R, then ' : '') + why; };
      const target = entry + 3 * R, trimAt = entry + 2 * R;
      let ck = k; // the 2 minute candle we last checked the close of
      for (const b of reg) {
        if (b.time <= c.end) continue;
        mfe = Math.max(mfe, b.high);
        if (b.low <= stop) { out(Math.min(stop, b.open) * (1 - SLIP), b.time, 'stop under breakout candle'); break; }
        if (v.exit === 'rr3' && b.high >= target) { out(Math.max(target, b.open), b.time, '3:1 target'); break; }
        if (v.exit === 'trim' && !trimmed && b.high >= trimAt) { pnl += 0.5 * (Math.max(trimAt, b.open) - entry); held = 0.5; trimmed = true; }
        // at the end of each 2 minute candle: back below the pre-market high, or (runner) below the 9 EMA
        const cc = c2[ck + 1];
        if (cc && b.time >= cc.end) {
          ck++;
          if (cc.close < pmh) { out(cc.close * (1 - SLIP), b.time, 'closed back below pre-market high'); break; }
          if ((v.exit === 'ema' || (v.exit === 'trim' && trimmed)) && cc.close < cc.ema) { out(cc.close * (1 - SLIP), b.time, 'closed below 9 EMA'); break; }
        }
        if (etMin(b.time * 1000) >= 955) { out(b.close, b.time, 'end of day'); break; }
      }
      if (held > 0) { const last = reg[reg.length - 1]; out(last.close, last.time, 'end of day'); }
      return { day: p.day, sym: p.sym, t: c.time * 1000, tmin: c.min, entry, stop: stop0, pmh, r: pnl / R, usd: 1000 * pnl / entry, how, gap: p.gap, price: entry, volX, stopPct: R / entry * 100, news: ctx.news, mfeR: (mfe - entry) / R, mins: exitT ? Math.round((exitT - c.end) / 60) : null };
    }
    return null;
  }

  function stats(list) {
    const n = list.length, w = list.filter(t => t.r > 0), l = list.filter(t => t.r <= 0);
    const gw = w.reduce((a, t) => a + t.r, 0), gl = -l.reduce((a, t) => a + t.r, 0), tot = gw - gl;
    const usd = list.reduce((a, t) => a + t.usd, 0), wu = w.reduce((a, t) => a + t.usd, 0), lu = l.reduce((a, t) => a + t.usd, 0);
    // worst run from a high point, adding the $1,000-a-trade results in date order
    let eq = 0, peak = 0, dd = 0; for (const t of list.slice().sort((a, b) => a.t - b.t)) { eq += t.usd; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
    return { n, win: n ? w.length / n : null, avgR: n ? tot / n : null, totalR: tot, pf: gl > 0 ? gw / gl : (gw > 0 ? 99 : null), usd, avgWinUsd: w.length ? wu / w.length : null, avgLossUsd: l.length ? lu / l.length : null, maxDD: dd };
  }
  const bucket = (list, key, edges, label) => edges.slice(0, -1).map((lo, i) => { const hi = edges[i + 1]; return { label: label(lo, hi), ...stats(list.filter(t => t[key] >= lo && t[key] < hi)) }; });

  async function run(opts) {
    const days = Math.min(250, Math.max(10, +opts.days || 250));
    const gen = ++job.gen, mine = () => gen === job.gen;
    Object.assign(job, { running: true, error: '', result: null, at: Date.now(), tick: Date.now() });
    try {
      const U = await universe(days, mine); if (!U) return;
      const { tradeDays, prevDay, picks, spyOk } = U;
      const results = VARIANTS.map(v => ({ ...v, trades: [] }));
      let done = 0, next = 0, stocks = 0;
      async function worker() {
        while (next < tradeDays.length) {
          const day = tradeDays[next++], list = picks[day];
          if (list.length && mine()) {
            const t0 = openUtc(day);
            const [m1, news] = await Promise.all([
              bars(list.map(p => p.sym), '1Min', new Date(t0 - 330 * 60e3).toISOString(), new Date(t0 + 390 * 60e3).toISOString()),
              // news from yesterday's close (16:00 New York) to this morning's open
              prevDay.get(day) ? newsFor(list.map(p => p.sym), openUtc(prevDay.get(day)) + 390 * 60e3, t0).catch(() => new Set()) : Promise.resolve(new Set()),
            ]);
            for (const p0 of list) {
              const one = m1[p0.sym]; if (!one) continue;
              const S = prepare(one, day); if (!S) continue;
              stocks++;
              const p = { ...p0, day }, hasNews = news.has(p.sym), ctx = { news: hasNews };
              for (const r of results) {
                if (r.gate && !p.gate) continue;
                if (r.market && !spyOk[day]) continue;
                if (r.catalyst && !(hasNews || p.open > p.h60)) continue;
                const x = trade(S, p, r, ctx); if (x) r.trades.push(x);
              }
            }
          }
          done++;
          if (!mine()) return;
          job.progress = `Testing day by day: ${done} of ${tradeDays.length} done`; job.tick = Date.now();
          await new Promise(r => setImmediate(r));
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      if (!mine()) return;
      for (const r of results) Object.assign(r, stats(r.trades));
      const main = results.find(r => r.main), bare = results.find(r => r.id === 'bare');
      const breakdown = t => ({
        byPrice: bucket(t, 'price', [1, 5, 20, 50, 1e9], (lo, hi) => hi > 1e8 ? `$${lo}+` : `$${lo}–$${hi}`),
        byGap: bucket(t, 'gap', [2, 5, 10, 20, 1e9], (lo, hi) => hi > 1e8 ? `Gapped ${lo}%+` : `Gapped ${lo}–${hi}%`),
        byTime: bucket(t, 'tmin', [570, 580, 590, 600, 615, 630], (lo, hi) => `${Math.floor(lo / 60)}:${String(lo % 60).padStart(2, '0')}–${Math.floor(hi / 60)}:${String(hi % 60).padStart(2, '0')} NY`),
        byMonth: [...new Set(t.map(x => x.day.slice(0, 7)))].sort().map(mo => ({ label: mo, ...stats(t.filter(x => x.day.startsWith(mo))) })),
        byNews: [{ label: 'Had news', ...stats(t.filter(x => x.news)) }, { label: 'No news', ...stats(t.filter(x => !x.news)) }],
        how: t.reduce((a, x) => { const k = x.how.replace(/^half at \+2R, then /, 'half at +2R, then … '); a[k] = (a[k] || 0) + 1; return a; }, {}),
      });
      job.result = {
        days: tradeDays.length, from: tradeDays[0], to: tradeDays[tradeDays.length - 1], stocks,
        variants: results.map(({ trades, ...r }) => ({ ...r,
          small: stats(trades.filter(x => x.price < 20)), large: stats(trades.filter(x => x.price >= 20)) })),
        main: breakdown(main.trades), bare: breakdown(bare.trades),
        trades: main.trades.slice().sort((a, b) => b.t - a.t),
        bareTrades: bare.trades.slice().sort((a, b) => b.t - a.t).slice(0, 300),
      };
      job.progress = 'Done';
      log(`PMH backtest finished: ${tradeDays.length} days, ${stocks} stock-days, video rules ${main.n} trades $${Math.round(main.usd)} at $1,000/trade`);
    } catch (e) { if (mine()) { job.error = e.message; job.progress = ''; } log('PMH backtest failed: ' + e.message); }
    finally { if (mine()) job.running = false; }
  }

  async function handle(req, res, p, readBody, json) {
    if (p !== '/api/strategies/pmh/backtest') return false;
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    if (req.method === 'POST') {
      const s = getSettings();
      if (!(s.alpacaKey && s.alpacaSecret)) { json(res, 400, { error: 'Add your Alpaca keys in Settings first.' }); return true; }
      if (job.running && Date.now() - job.tick < 10 * 60e3) { json(res, 409, { error: 'This backtest is already running.' }); return true; }
      let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
      run(b);
    }
    json(res, 200, { running: job.running, progress: job.progress, error: job.error, result: job.result, at: job.at });
    return true;
  }
  return { handle, _test: { prepare, trade, stats } };
}

module.exports = { startPmh, VARIANTS };
