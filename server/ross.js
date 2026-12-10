// Tapeline: the Ross Cameron momentum bot ("micro pullback" on 1 minute candles).
// Its own bot, kept apart from the 9 EMA / VWAP bot: its own settings (settings.rossBot), its own order ids
// (trb-, trbx-, trbs-) on the same Alpaca PAPER account, its own page (/ross) and its own backtest.
//
// The rules, as Joshua confirmed them (2026-12-10):
//  Stocks: one of the top 5 % gainers right now, meeting at least 3 of the 5 pillars (Joshua, 2026-12-10):
//          $1-$20 (always), up 10%+ on the day (20%+ in pre-market), relative volume 5x+, float under 20M,
//          news in the last 24 hours.
//  Entry:  after a strong move up, 1-3 candles pull back on lighter volume; buy when price breaks the
//          high of the last pullback candle (the first candle to make a new high), with MACD positive
//          (MACD line above its signal line). 1 minute candles.
//  Stop:   the low of the pullback. Skip if that is more than 30 cents under the entry.
//  Exits:  2:1 target: sell half there and move the stop to breakeven, then trail the rest under the
//          1 minute 9 EMA. Breakout or bail out: after 5 minutes, sell if it's not at least +0.5R.
//  Day:    new trades 07:00-11:00 New York (12:00-16:00 UK), one trade open at a time, everything sold
//          by 11:30 New York. £1,000 position a trade. Stop for the day after £100 lost or 3 losing trades.
const { DEFAULTS: BOT_DEFAULTS } = require('./bot');
const { expectedFrac } = require('./engine');

const RULES = { lookback: 6, surgePct: 3, maxPull: 3, maxRetrace: 0.6, maxStop: 0.30, chase: 0.5 };

const DEFAULTS = {
  ...BOT_DEFAULTS,
  strategy: 'microPullback', universe: 'movers',
  posGbp: 1000, maxLossGbp: 100, maxLosers: 3, maxOpen: 1, oneTradePerStock: false,
  maxTrades: 10, maxLoss: 150, risk: 50, maxPos: 5000,
  startET: 420, endET: 660, flatET: 690,  // new trades 07:00-11:00 New York, sell anything left at 11:30
  minPrice: 1, maxPrice: 20, minChg: 10, minRv: 5, maxFloat: 20, needNews: true, topGainers: 5, maxSpread: 2,
  candle: 1, stopAt: 'own', trail: 'half', targetR: 2, beAtR: 2, timeStopMins: 5,
  maxStopPct: 50, maxStopCents: 30,
  pillars: 3, preChg: 20,                // any 3 of the 5 pillars (price, up %, rel vol, float, news); 20%+ up counts in pre-market
  oneRed: false,                         // only the "1 small red candle after a breakout" pattern
  frontSide: true,                       // only before MACD's first cross down since the stock started moving
};

// MACD (12, 26, 9) on candle closes; adds .macd and .sig to each candle
function addMacd(C) {
  let a = null, b = null, s = null, e = null;
  for (const c of C) {
    e = e == null ? c.close : e + (c.close - e) * 0.2; if (c.ema == null) c.ema = e; // 9 EMA
    a = a == null ? c.close : a + (c.close - a) * (2 / 13);
    b = b == null ? c.close : b + (c.close - b) * (2 / 27);
    c.macd = a - b; s = s == null ? c.macd : s + (c.macd - s) * 0.2; c.sig = s;
  }
  return C;
}

// The micro pullback setup on today's FINISHED 1 minute candles C (C[n-1] is the last finished one).
// Returns { trigger, stop, ... } (buy if price goes over trigger) or { skip }.
function setup(C, opt = {}) {
  const R = { ...RULES, ...opt }, n = C.length;
  if (n < 8) return { skip: 'not enough candles yet' };
  // the peak: the highest candle of the last maxPull+1, and 1-3 candles since it (the pullback)
  let p = n - 1; for (let i = n - 1; i >= Math.max(0, n - 1 - R.maxPull); i--) if (C[i].high > C[p].high) p = i;
  if (p === n - 1) return { skip: 'no pullback yet (still making new highs)' };
  const pull = C.slice(p + 1), peak = C[p];
  if (pull.length > R.maxPull) return { skip: 'pullback too long' };
  if (pull.some(c => c.high > peak.high)) return { skip: 'no pullback' };
  // a strong move up into the peak, at or near the high of the day
  let hod = 0; for (let i = 0; i < p; i++) hod = Math.max(hod, C[i].high);
  if (peak.high < hod * 0.98) return { skip: 'pulled back from below the high of day' };
  if (opt.newHod && !(peak.high > hod)) return { skip: 'the push did not make a new high of day' };
  // Joshua's example (2026-12-10): a breakout to a new high, then exactly 1 small red candle that holds above the 9 EMA
  if (opt.oneRed) {
    const r = pull[0];
    if (pull.length !== 1) return { skip: 'wants exactly 1 pullback candle' };
    if (!(r.close < r.open)) return { skip: 'the pullback candle is not red' };
    if (!(peak.close > peak.open) || (r.open - r.close) > 0.5 * (peak.close - peak.open)) return { skip: 'the red candle is not small next to the breakout candle' };
    if (!(peak.high > hod)) return { skip: 'the push did not break out to a new high of day' };
    if (r.ema != null && r.low < r.ema) return { skip: 'the red candle dipped under the 9 EMA' };
  }
  const run = C.slice(Math.max(0, p - R.lookback), p + 1), base = Math.min(...run.map(c => c.low));
  const surge = (peak.high / base - 1) * 100;
  if (surge < R.surgePct) return { skip: `move up only ${surge.toFixed(1)}% (needs ${R.surgePct}%+)` };
  const greens = C.slice(Math.max(0, p - 2), p + 1).filter(c => c.close > c.open).length;
  if (greens < 2) return { skip: 'not a strong move (fewer than 2 of the last 3 candles green)' };
  // lighter volume on the pullback than on the push
  const pushVol = C.slice(Math.max(0, p - 2), p + 1).reduce((a, c) => a + c.volume, 0) / Math.min(3, p + 1);
  const pullVol = pull.reduce((a, c) => a + c.volume, 0) / pull.length;
  if (!(pullVol < pushVol)) return { skip: 'volume not lighter on the pullback' };
  if (opt.volSpike) { const before = C.slice(Math.max(0, p - 22), Math.max(0, p - 2)); const avg = before.length ? before.reduce((a, c) => a + c.volume, 0) / before.length : 0; if (!(avg > 0 && pushVol >= opt.volSpike * avg)) return { skip: 'no volume spike on the push' }; }
  const low = Math.min(...pull.map(c => c.low));
  if ((peak.high - low) > R.maxRetrace * (peak.high - base)) return { skip: 'pulled back too deep' };
  const last = C[n - 1];
  if (!opt.noMacd && !(last.macd > last.sig)) return { skip: 'MACD negative' };
  // Ross (video A3sbJBOLGuI, 2026-12-10): only trade the front side of the move, from when the stock first
  // spikes (first candle 10%+ over yesterday's close) until MACD first crosses back down
  if (opt.frontSide) {
    let start = -1;
    if (opt.prev > 0) start = C.findIndex(c => c.high >= opt.prev * 1.1);
    else { start = 0; for (let i = 1; i <= p; i++) if (C[i].low < C[start].low) start = i; } // no close known: from the low of day
    if (start >= 0) {
      let up = false;
      for (let i = start; i < n; i++) { const c = C[i]; if (c.macd > c.sig) up = true; else if (up && c.macd < c.sig) return { skip: 'past the front side: MACD already crossed down since the stock started moving' }; }
    }
  }
  if (opt.vwap && !(last.vwap != null && last.close > last.vwap && last.close > last.ema)) return { skip: 'not above VWAP and the 9 EMA' };
  const trigger = last.high, entry = +(trigger + 0.01).toFixed(4), stop = +(low - 0.01).toFixed(4), risk = entry - stop;
  if (!(risk > 0)) return { skip: 'no room for a stop' };
  if (risk > R.maxStop + 1e-9) return { skip: `stop ${Math.round(risk * 100)} cents away (max ${Math.round(R.maxStop * 100)})` };
  if (opt.maxStopPct && risk / entry * 100 > opt.maxStopPct) return { skip: `stop ${(risk / entry * 100).toFixed(1)}% away (max ${opt.maxStopPct}%)` };
  return { trigger, entry, stop, risk, peak: peak.high, base, low, pullback: pull.length, surge, pushVol, pullVol, macd: last.macd, sig: last.sig, peakAt: peak.time };
}

// --- the live strategy, for the bot framework in bot.js ---
const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit', year: 'numeric', month: '2-digit', day: '2-digit' });
function etInfo(ms) { const p = Object.fromEntries(etFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute }; }

function makeStrategies(getCfg) {
  return {
    microPullback: {
      name: 'Ross Cameron micro pullback (1 minute)',
      about: 'Top gainers only. After a strong push up, waits for 1 to 3 candles to pull back on lighter volume, then buys the break of the last pullback candle\'s high with MACD positive. Stop under the pullback low (max 30 cents). Sells half at 2:1 and moves the stop to breakeven, then trails the rest under the 9 EMA. Sells if it isn\'t working after 5 minutes.',
      check(c, s) {
        // c: 1 minute candles with the one being built last; s: the stock's live numbers
        const n = c.length; if (n < 10) return { skip: 'not enough candles' };
        const cur = c[n - 1], { day } = etInfo(cur.time * 1000), mins = etInfo(Date.now()).min;
        const done = addMacd(c.slice(0, -1).map(b => ({ ...b })));
        const today = done.filter(b => etInfo(b.time * 1000).day === day);
        const cfg = getCfg();
        const d = setup(today, { maxStop: (cfg.maxStopCents || 30) / 100, oneRed: !!cfg.oneRed, frontSide: cfg.frontSide !== false, prev: s.prev });
        if (d.skip) return d;
        const price = s.price;
        if (!(price > d.trigger)) return { skip: 'waiting for the break' };
        if (price - d.entry > RULES.chase * d.risk) return { skip: 'already ran past the entry' };
        return { entry: Math.max(price, d.entry), stop: d.stop, target: d.entry + 2 * d.risk, unit: d.risk,
          said: 'set up a micro pullback', buyNote: 'Micro pullback broke out',
          why: { peak: d.peak, pullLow: d.low, pullback: d.pullback, surge: d.surge, macd: d.macd, sig: d.sig, trigger: d.trigger, candles: 1 } };
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Backtest: the same rules on the past year of 1 minute candles.
// Stocks each day: every stock whose day's high was 10%+ over yesterday's close ($1-$20, 100K+ shares).
// That list can include later information, but every rule (up %, relative volume, top 5 rank, news,
// the setup itself) is checked only with what was known at that minute, so a stock only counts once
// it had really qualified. Float is today's shares outstanding (SEC), as history isn't available.
// Results: R (profit / risk), and £ for a £1,000 position a trade. Entries pay 0.1% slippage, exits too.
// ---------------------------------------------------------------------------------------------
const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';
const SHARES = 'https://raw.githubusercontent.com/MMinstermaint/tapeline/data/shares.json';
const SLIP = 0.001;
const offCache = new Map();
function etOff(ms) {
  const h = Math.floor(ms / 3600e3); let off = offCache.get(h);
  if (off == null) { const d = new Date(h * 3600e3); off = Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC'); offCache.set(h, off); }
  return off;
}
const etDay = ms => new Date(ms + etOff(ms)).toISOString().slice(0, 10);
const etMin = ms => Math.floor(((ms + etOff(ms)) % 864e5) / 60e3);
const nyUtc = (day, min) => { const noon = Date.parse(day + 'T12:00:00Z'); return Date.parse(day + 'T00:00:00Z') + min * 60e3 - etOff(noon); };

// The backtest's main test is the Ross bot's saved settings; each other test changes one thing.
const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
function baseFrom(c) {
  return { top: c.topGainers > 0 ? c.topGainers : 30, pillars: c.pillars > 0 ? c.pillars : 5, minPrice: c.minPrice, maxPrice: c.maxPrice, minChg: c.minChg,
    preChg: c.preChg > 0 ? Math.max(c.minChg, c.preChg) : c.minChg, minRv: c.minRv, maxFloat: c.maxFloat, needNews: !!c.needNews, macd: true,
    maxStop: (c.maxStopCents || 30) / 100, bail: c.timeStopMins || 0, targetR: c.targetR > 0 ? c.targetR : 2, exit: c.trail === 'off' ? 'all' : 'half', red: false, oneRed: !!c.oneRed, frontSide: c.frontSide !== false,
    start: c.startET, end: c.endET, flat: c.flatET > 0 ? c.flatET : 955, limits: true, maxOpen: c.maxOpen || 0, maxTrades: c.maxTrades || 99,
    maxLosers: c.maxLosers || 0, maxLossGbp: c.maxLossGbp || 0, pos: c.posGbp > 0 ? c.posGbp : 1000 };
}
function variantsFor(b) {
  const v = [
    { id: 'main', name: 'Your settings', main: true },
    ...[3, 4, 5].filter(n => n !== b.pillars).map(n => ({ id: 'p' + n, name: n === 5 ? 'All 5 pillars' : `Any ${n} of the 5 pillars`, pillars: n })),
    b.top !== 5 ? { id: 'top5', name: 'Top 5 gainers only', top: 5 } : { id: 'top10', name: 'Top 10 gainers', top: 10 },
    { id: 'noMacd', name: 'No MACD check', macd: false },
    { id: 'stop20', name: `Max stop ${Math.round(b.maxStop * 100) - 10} cents`, maxStop: Math.max(0.05, b.maxStop - 0.10) },
    b.bail > 0 ? { id: 'noBail', name: 'No bail out', bail: 0 } : { id: 'bail5', name: 'Bail out after 5 minutes', bail: 5 },
    { id: 'bail3', name: 'Bail out after 3 minutes', bail: 3 },
    b.exit === 'all' ? { id: 'half', name: `Half at ${b.targetR}:1, trail the rest`, exit: 'half' } : { id: 'all2R', name: `Sell it all at ${b.targetR}:1 (no runner)`, exit: 'all' },
    { id: 'red', name: 'Also sell on a big red candle', red: true },
    { id: 'pre', name: `Pre-market only (${hm(b.start)}-09:30)`, end: Math.min(b.end, 570) },
    { id: 'open', name: `Market hours only (09:30-${hm(b.end)})`, start: Math.max(b.start, 570) },
    { id: 'noLimits', name: 'No daily limits, trades overlap', limits: false },
    // entry and risk filters (2026-12-10: the first run's trades mostly stopped out within minutes)
    { id: 'stop10', name: 'Max stop 10 cents', maxStop: 0.10, group: 'Tighter entries' },
    { id: 'stop15', name: 'Max stop 15 cents', maxStop: 0.15 },
    { id: 'pct5', name: 'Stop no more than 5% of the price', maxStopPct: 5 },
    { id: 'risk', name: `Fixed £${Math.round((b.maxLossGbp || 100) / 3)} risk a trade (instead of £${b.pos} position)`, riskGbp: Math.round((b.maxLossGbp || 100) / 3) },
    { id: 'vwap', name: 'Only above VWAP and the 9 EMA', vwap: true },
    { id: 'vol', name: 'Only when the push came on a 3x volume spike', volSpike: 3 },
    { id: 'hod', name: 'Only when the push made a new high of day', newHod: true },
    { id: 'close', name: 'Wait for a 1 min close above the pullback high', closeAbove: true },
    { id: 'combo', name: 'All of: 15c / 5% stop, above VWAP + 9 EMA, new high of day, 3x volume', maxStop: Math.min(b.maxStop, 0.15), maxStopPct: 5, vwap: true, newHod: true, volSpike: 3 },
    { id: 'combo5', name: 'Same, with all 5 pillars', maxStop: Math.min(b.maxStop, 0.15), maxStopPct: 5, vwap: true, newHod: true, volSpike: 3, pillars: 5 },
    // Joshua's example chart (2026-12-10)
    ...(b.oneRed ? [{ id: 'anyPull', name: 'Any 1-3 candle pullback (not just 1 small red)', oneRed: false, group: 'Your example: 1 small red candle after a breakout' }]
      : [{ id: 'oneRed', name: '1 small red candle after a new high, holding the 9 EMA', oneRed: true, group: 'Your example: 1 small red candle after a breakout' }]),
    { id: 'oneRedVwap', name: '1 small red, and above VWAP', oneRed: true, vwap: true },
    { id: 'oneRed15', name: '1 small red, max stop 15 cents', oneRed: true, maxStop: Math.min(b.maxStop, 0.15) },
    { id: 'oneRedTop10', name: '1 small red, top 10 gainers', oneRed: true, top: 10 },
    { id: 'oneRedNoBail', name: '1 small red, no bail out', oneRed: true, bail: 0 },
    // Ross's "highest win rate" small account rules (video A3sbJBOLGuI, 2026-12-10)
    b.frontSide ? { id: 'anySide', name: 'Also after MACD has crossed down (not just the front side)', frontSide: false, group: 'Ross video: highest win rate rules' }
      : { id: 'front', name: 'Front side only (before MACD first crosses down)', frontSide: true, group: 'Ross video: highest win rate rules' },
    { id: 'win710', name: '07:00-10:00 only', frontSide: true, end: Math.min(b.end, 600) },
    { id: 'vStop20', name: 'Max stop 20 cents', frontSide: true, maxStop: Math.min(b.maxStop, 0.20) },
    { id: 'up50', name: 'Up 50%+ today', frontSide: true, minChg: Math.max(b.minChg, 50), preChg: Math.max(b.preChg, 50) },
    { id: 'all5', name: 'All 5 pillars (news and float required)', frontSide: true, pillars: 5 },
    { id: 'float5', name: 'Float under 5M', frontSide: true, maxFloat: 5 },
    { id: 'video', name: 'All of the above (his small account rules)', frontSide: true, end: Math.min(b.end, 600), maxStop: Math.min(b.maxStop, 0.20), minChg: Math.max(b.minChg, 50), preChg: Math.max(b.preChg, 50), pillars: 5, maxFloat: 5 },
  ];
  return v.map(x => ({ ...b, ...x }));
}

function startRossBacktest({ getSettings, log }) {
  const job = { running: false, progress: '', error: '', result: null, at: 0, tick: 0, gen: 0 };
  const H = () => { const s = getSettings(); return { 'APCA-API-KEY-ID': s.alpacaKey, 'APCA-API-SECRET-KEY': s.alpacaSecret }; };
  const feed = () => getSettings().alpacaFeed === 'iex' ? 'iex' : 'sip';
  async function get(url, tries = 4, headers = H()) {
    for (let i = 0; ; i++) {
      let r;
      try { r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) }); } catch (e) { if (i >= tries) throw new Error(`can't reach ${new URL(url).host}`); await new Promise(r => setTimeout(r, 1000 * (i + 1))); continue; }
      if ((r.status === 429 || r.status >= 500) && i < tries) { await new Promise(r => setTimeout(r, 3000 * (i + 1))); continue; }
      if (r.status === 401 || r.status === 403) throw new Error('Alpaca rejected the keys. Check them in Settings.');
      if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}: ${(await r.text()).slice(0, 160)}`);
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
  // headline times per stock between two times
  async function newsFor(symbols, start, end) {
    const hit = new Map(); let token = '', pages = 0;
    do {
      const j = await get(`${DATA}/v1beta1/news?symbols=${symbols.map(encodeURIComponent).join(',')}&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}&limit=50&include_content=false${token ? '&page_token=' + token : ''}`);
      for (const n of j.news || []) for (const s of n.symbols || []) { const t = Date.parse(n.created_at); (hit.get(s) || hit.set(s, []).get(s)).push(t); }
      token = j.next_page_token;
    } while (token && ++pages < 10);
    return hit;
  }

  async function universe(days, mine, U0) {
    job.progress = 'Finding the trading days…';
    const cal = await get(`${PAPER}/v2/calendar?start=${new Date(Date.now() - (days * 1.5 + 40) * 864e5).toISOString().slice(0, 10)}&end=${etDay(Date.now() - 864e5)}`);
    const all = cal.map(d => d.date).filter(d => d < etDay(Date.now()));
    const tradeDays = all.slice(-days), prevDay = new Map(all.map((d, i) => [d, all[i - 1]]));
    const start = new Date(Date.parse(tradeDays[0]) - 40 * 864e5).toISOString().slice(0, 10), end = tradeDays[tradeDays.length - 1] + 'T23:59:59Z';
    const dayOf = b => etDay(b.time * 1000 + 12 * 3600e3);
    let shares = {};
    try { shares = (await get(SHARES, 2, {})).shares || {}; } catch {}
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
          const y = list[k - 1], b = list[k];
          if (!(b.high >= y.close * 1.05 && b.low <= U0.maxPrice && b.high >= U0.minPrice && b.volume >= 1e5)) continue;
          let v = 0; for (let j = k - 20; j < k; j++) v += list[j].volume;
          const sh = shares[sym] ? shares[sym][0] : null;
          picks[day].push({ sym, prev: y.close, avgVol: v / 20, up: b.high / y.close, shares: sh });
        }
      }
    }
    for (const d of tradeDays) picks[d] = picks[d].sort((a, b) => b.up - a.up).slice(0, 80);
    return { tradeDays, prevDay, picks };
  }

  // every setup that broke out on one stock in one day, with the facts the variants need to pick from
  function signals(p, one, day, opt) {
    const C = addMacd(one.map(b => ({ ...b, min: etMin(b.time * 1000) })));
    let e = null, vol = 0, hod = 0, pv = 0;
    for (const c of C) { e = e == null ? c.close : e + (c.close - e) * 0.2; c.ema = e; vol += c.volume; pv += (c.high + c.low + c.close) / 3 * c.volume; c.vwap = vol ? pv / vol : c.close; c.cum = vol; hod = Math.max(hod, c.high); c.hod = hod; }
    const out = [];
    for (let k = 8; k < C.length; k++) {
      const b = C[k]; if (b.min < 420 || b.min >= 660) continue;
      const d = setup(C.slice(0, k), { ...opt, prev: p.prev });
      if (d.skip) continue;
      if (!(b.high > d.trigger)) continue;
      let fill = Math.max(b.open, d.entry);
      if (opt.closeAbove) { if (!(b.close > d.trigger)) continue; fill = b.close; if (fill - d.entry > d.risk) continue; } // waits for the candle to close above: fills at that close
      else if (fill - d.entry > RULES.chase * d.risk) continue;
      out.push({ k, t: b.time, min: b.min, d, fill, C, p, prevC: C[k - 1] });
    }
    return out;
  }

  function simulate(sig, v) {
    const { C, k, d } = sig, entry = sig.fill * (1 + SLIP), stop0 = d.stop, R = entry - stop0;
    let held = 1, pnl = 0, stop = stop0, trimmed = false, how = '', exitT = null;
    const target = d.entry + v.targetR * d.risk;
    const out = (px, t, why) => { pnl += held * (px - entry); held = 0; exitT = t; how = (trimmed ? `half at ${v.targetR}:1, then ` : '') + why; };
    // the entry candle itself: if it closed under the stop, it stopped out there
    if (!v.closeAbove && C[k].close <= stop) out(stop * (1 - SLIP), C[k].time, 'stopped in the entry candle');
    for (let j = k + 1; held > 0 && j < C.length; j++) {
      const b = C[j];
      if (b.min >= v.flat) { out(b.open * (1 - SLIP), b.time, `${hm(v.flat)} sell-off`); break; }
      if (b.low <= stop) { out(Math.min(stop, b.open) * (1 - SLIP), b.time, stop >= entry ? 'breakeven / trailing stop' : 'stop'); break; }
      if (!trimmed && b.high >= target) {
        const px = Math.max(target, b.open);
        if (v.exit === 'all') { out(px, b.time, `${v.targetR}:1 target`); break; }
        pnl += 0.5 * (px - entry); held = 0.5; trimmed = true; stop = Math.max(stop, entry + 0.01);
      }
      if (trimmed) { const tr = b.ema * 0.995; if (tr > stop && tr < b.close) stop = tr; }
      if (v.red && b.close < b.open && (b.open - b.close) >= R) { out(b.close * (1 - SLIP), b.time, 'big red candle'); break; }
      if (v.bail > 0 && !trimmed && b.time + 60 - C[k].time >= v.bail * 60 && b.close < entry + 0.5 * R) { out(b.close * (1 - SLIP), b.time, `not working after ${v.bail} min`); break; }
    }
    if (held > 0) { const last = C[C.length - 1]; out(last.close * (1 - SLIP), last.time, `${hm(v.flat)} sell-off`); }
    return { day: sig.p.day, sym: sig.p.sym, t: sig.t * 1000, tmin: sig.min, entry, stop: stop0, target, r: pnl / R, gbp: v.riskGbp > 0 ? v.riskGbp * pnl / R : v.pos * pnl / entry, how, price: entry,
      chg: sig.chg, rv: sig.rv, rank: sig.rank, stopC: Math.round(R * 100), pullback: d.pullback, exit: exitT * 1000, mins: exitT ? Math.round((exitT - sig.t) / 60) : 0 };
  }

  function stats(list) {
    const n = list.length, w = list.filter(t => t.r > 0), l = list.filter(t => t.r <= 0);
    const gw = w.reduce((a, t) => a + t.r, 0), gl = -l.reduce((a, t) => a + t.r, 0), tot = gw - gl;
    const gbp = list.reduce((a, t) => a + t.gbp, 0), wu = w.reduce((a, t) => a + t.gbp, 0), lu = l.reduce((a, t) => a + t.gbp, 0);
    let eq = 0, peak = 0, dd = 0; for (const t of list.slice().sort((a, b) => a.t - b.t)) { eq += t.gbp; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
    const days = new Set(list.map(t => t.day)).size;
    return { n, win: n ? w.length / n : null, avgR: n ? tot / n : null, totalR: tot, pf: gl > 0 ? gw / gl : (gw > 0 ? 99 : null), gbp, avgWin: w.length ? wu / w.length : null, avgLoss: l.length ? lu / l.length : null, maxDD: dd, days };
  }
  const bucket = (list, key, edges, label) => edges.slice(0, -1).map((lo, i) => { const hi = edges[i + 1]; return { label: label(lo, hi), ...stats(list.filter(t => t[key] >= lo && t[key] < hi)) }; });
  const hhmm = m => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;

  async function run(opts) {
    const days = Math.min(250, Math.max(5, +opts.days || 250));
    const gen = ++job.gen, mine = () => gen === job.gen;
    Object.assign(job, { running: true, error: '', result: null, at: Date.now(), tick: Date.now() });
    try {
      const c = Object.assign({}, DEFAULTS, getSettings().rossBot || {}), base = baseFrom(c), VARIANTS = variantsFor(base);
      const U = await universe(days, mine, base); if (!U) return;
      const { tradeDays, prevDay, picks } = U;
      const results = VARIANTS.map(v => ({ ...v, trades: [], stopped: 0 }));
      let done = 0, next = 0, stocks = 0;
      async function worker() {
        while (next < tradeDays.length) {
          const day = tradeDays[next++], list = picks[day];
          if (list.length && mine()) {
            const t0 = nyUtc(day, 240), t1 = nyUtc(day, 690);
            const m1 = {};
            for (let i = 0; i < list.length; i += 40) Object.assign(m1, await bars(list.slice(i, i + 40).map(p => p.sym), '1Min', new Date(t0).toISOString(), new Date(t1).toISOString()));
            let news = new Map();
            try { for (let i = 0; i < list.length; i += 40) { const h = await newsFor(list.slice(i, i + 40).map(p => p.sym), t0 - 24 * 3600e3, t1); for (const [s, ts] of h) news.set(s, (news.get(s) || []).concat(ts)); } } catch {}
            // per stock: candles, and a quick "price and volume at minute t" lookup for ranking
            const S = list.map(p0 => ({ p: { ...p0, day }, C: m1[p0.sym] || [] })).filter(x => x.C.length > 20);
            stocks += S.length;
            const at = (x, tSec) => { // last finished candle before tSec
              let lo = 0, hi = x.C.length - 1, r = -1;
              while (lo <= hi) { const m = (lo + hi) >> 1; if (x.C[m].time < tSec) { r = m; lo = m + 1; } else hi = m - 1; }
              if (r < 0) return null; let cum = 0; for (let i = 0; i <= r; i++) cum += x.C[i].volume; return { price: x.C[r].close, cum };
            };
            const rankAt = (sym, tSec) => {
              const rows = [];
              for (const x of S) { const a = at(x, tSec); if (!a || a.cum < 1e5 || a.price < base.minPrice || a.price > base.maxPrice) continue; rows.push([x.p.sym, a.price / x.p.prev]); }
              rows.sort((a, b) => b[1] - a[1]); const i = rows.findIndex(r => r[0] === sym); return i < 0 ? 999 : i + 1;
            };
            // signals, worked out once per stock for each MACD / stop combination the variants use
            const sigCache = new Map();
            const sigsFor = (x, v) => {
              const o = { noMacd: !v.macd, maxStop: v.maxStop, maxStopPct: v.maxStopPct || 0, vwap: !!v.vwap, newHod: !!v.newHod, volSpike: v.volSpike || 0, closeAbove: !!v.closeAbove, oneRed: !!v.oneRed, frontSide: !!v.frontSide };
              const key = x.p.sym + '|' + JSON.stringify(o);
              if (!sigCache.has(key)) {
                const list = signals(x.p, x.C, day, o);
                for (const s of list) {
                  const a = { price: s.prevC.close, cum: s.C.slice(0, s.k).reduce((q, c) => q + c.volume, 0) };
                  s.chg = (a.price / x.p.prev - 1) * 100;
                  s.rv = x.p.avgVol ? a.cum / (x.p.avgVol * expectedFrac(s.t * 1000)) : 0;
                  s.rank = rankAt(x.p.sym, s.t);
                  s.price = a.price;
                  s.hasNews = (news.get(x.p.sym) || []).some(t => t <= s.t * 1000 && t > s.t * 1000 - 24 * 3600e3);
                }
                sigCache.set(key, list);
              }
              return sigCache.get(key);
            };
            for (const r of results) {
              const cands = [];
              for (const x of S) {
                // float: today's shares outstanding (unknown counts as not met, as in the live bot)
                const floatOk = !(r.maxFloat > 0) || (x.p.shares != null && x.p.shares <= r.maxFloat * 1e6);
                for (const s of sigsFor(x, r)) {
                  if (s.min < r.start || s.min >= r.end) continue;
                  if (s.price < r.minPrice || s.price > r.maxPrice) continue; // the price range always applies (pillar 1)
                  if (s.rank > r.top) continue;
                  const met = [true, s.chg >= (s.min < 570 ? r.preChg : r.minChg), s.rv >= r.minRv, floatOk, s.hasNews];
                  const n = met.filter(Boolean).length;
                  if (n < r.pillars) continue;
                  s.met = n;
                  cands.push(s);
                }
              }
              cands.sort((a, b) => a.t - b.t);
              let lostGbp = 0, losers = 0, n = 0, stopped = false; const open = []; // exit times of trades still open
              for (const s of cands) {
                const now = s.t * 1000;
                for (let i = open.length - 1; i >= 0; i--) if (open[i] < now) open.splice(i, 1);
                if (r.limits) {
                  if (stopped || n >= r.maxTrades) break;
                  if (r.maxOpen > 0 && open.length >= r.maxOpen) continue; // trades open at once
                }
                const tr = simulate(s, r); tr.met = s.met; r.trades.push(tr); n++;
                open.push(tr.exit + 60e3);
                if (tr.gbp < 0) { losers++; lostGbp += tr.gbp; }
                else lostGbp += tr.gbp;
                if (r.limits && ((r.maxLosers > 0 && losers >= r.maxLosers) || (r.maxLossGbp > 0 && lostGbp <= -r.maxLossGbp))) { stopped = true; r.stopped++; }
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
      const main = results.find(r => r.main), t = main.trades;
      job.result = {
        settings: base, days: tradeDays.length, from: tradeDays[0], to: tradeDays[tradeDays.length - 1], stocks,
        variants: results.map(({ trades, ...r }) => r),
        byMonth: [...new Set(t.map(x => x.day.slice(0, 7)))].sort().map(mo => ({ label: mo, ...stats(t.filter(x => x.day.startsWith(mo))) })),
        byTime: bucket(t, 'tmin', [420, 480, 540, 570, 600, 630, 660], (lo, hi) => `${hhmm(lo)}–${hhmm(hi)} NY`),
        byPrice: bucket(t, 'price', [1, 2, 3, 5, 10, 21], (lo, hi) => `$${lo}–$${hi === 21 ? 20 : hi}`),
        byStop: bucket(t, 'stopC', [0, 6, 11, 21, 31], (lo, hi) => `${lo}–${hi - 1} cents`),
        byRank: bucket(t, 'rank', [1, 2, 3, 4, 6, 11, 31], (lo, hi) => hi - lo === 1 ? `#${lo} gainer` : `#${lo}–${hi - 1} gainer`),
        byPillars: bucket(t, 'met', [3, 4, 5, 6], lo => `${lo} of 5 pillars`),
        how: t.reduce((a, x) => { a[x.how] = (a[x.how] || 0) + 1; return a; }, {}),
        trades: t.slice().sort((a, b) => b.t - a.t),
      };
      job.progress = 'Done';
      log(`Ross backtest finished: ${tradeDays.length} days, ${stocks} stock-days, your settings ${main.n} trades £${Math.round(main.gbp)} at £${base.pos}/trade`);
    } catch (e) { if (mine()) { job.error = e.message; job.progress = ''; } log('Ross backtest failed: ' + e.message); }
    finally { if (mine()) job.running = false; }
  }

  async function handle(req, res, p, readBody, json) {
    if (p !== '/api/ross/backtest') return false;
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
  return { handle, _test: { signals, simulate, stats } };
}

module.exports = { DEFAULTS, RULES, variantsFor, baseFrom, setup, addMacd, makeStrategies, startRossBacktest };
