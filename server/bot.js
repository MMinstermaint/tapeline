// Tapeline bot: trades Tapeline's alerts on an Alpaca PAPER account only.
// In regular hours every entry carries its stop (held by Alpaca), plus either a fixed target or a trailing stop the bot moves up; sized from a fixed dollar risk,
// In pre-market and after-hours Alpaca only takes limit orders, so there the bot watches the stop and target itself and sells with limit orders.
// with daily limits and a Stop button that cancels the bot's orders and sells its positions.
// Strategies are small functions that look at a live alert and the stock's state and return
// { stop } to buy, or { skip: 'reason' }.
const { etParts } = require('./engine');

const PAPER = 'https://paper-api.alpaca.markets'; // never the live endpoint
const DATA = 'https://data.alpaca.markets';
// Order id prefixes (per bot, so two bots on one paper account never touch each other's orders).
// The 9 EMA bot: tlb- entries, tlbx- exits (Stop button, end of day, half at target), tlbs- stops it moved up.
// trailing trades carry their starting risk per share, target and mode in the order id,
// so the bot can pick them up again after a restart: tlb-SYM-time-r0.25-t6.10-mh
// pre-market / after-hours entries have -e- before the r part, and mode f = fixed target: tlb-SYM-time-e-r0.25-t6.10-mf
const meta = id => { const m = /-r([\d.]+)-t([\d.]+)-m([thf])$/.exec(id || ''); return m ? { r: +m[1], t: +m[2], m: { h: 'half', t: 'trail', f: 'off' }[m[3]], ext: /-e-r[\d.]+-t/.test(id) } : null; };
// which part of the day a New York minute is in (for tagging trades): before 9:30 pre-market, after 16:00 after-hours
const sessionOf = min => min < 570 ? 'pre' : min < 960 ? 'regular' : 'post';
const SESSION_NAME = { pre: 'pre-market', regular: 'regular hours', post: 'after-hours' };

const DEFAULTS = {
  on: false, strategy: 'emaVwap', universe: 'movers', watchlist: '',
  risk: 50, maxTrades: 5, maxLoss: 150, maxPos: 5000,
  startET: 600, endET: 810,            // 10:00 to 13:30 New York (15:00 to 18:30 UK). Can run 4:00 (pre-market) to 20:00 (end of after-hours)
  minPrice: 1, maxPrice: 20, minChg: 10, minRv: 2, maxFloat: 0, needNews: false, maxSpread: 1.5,
  topGainers: 0,                       // only buy stocks that are one of the N biggest % gainers right now (0 = off)
  timeStopMins: 15, candle: 5,
  targetR: 0,                          // fixed target as a multiple of the risk (3 = 3:1); 0 = the strategy's own target          // candle size in minutes: 1 or 5
  stopAt: 'third',                     // where the stop goes: 'third' (video: 1/3 of the move under the cross), 'half', 'lod' (just under the low of day)
  trail: 'half',                       // 'off' (fixed target), 'half' (sell half at target, trail the rest), 'trail' (no target, trail it all)
  // used by the Ross Cameron bot (off / unchanged for the 9 EMA bot):
  posGbp: 0,                           // size each trade as a £ position (0 = size from the $ risk instead)
  maxLossGbp: 0,                       // stop for the day after losing this many £ (0 = use the $ limit)
  maxLosers: 0,                        // stop for the day after this many losing trades (0 = off)
  maxOpen: 0,                          // most trades open at once (0 = no limit)
  oneTradePerStock: true,              // only one trade a stock a day
  maxStopPct: 8,                       // skip if the stop is more than this % under the entry
  beAtR: 1,                            // move the stop to breakeven at this many R up (trailing modes)
  flatET: 0,                           // sell everything at this New York minute (0 = 10 minutes before the session ends)
  fx: 0,                               // US dollars per £ (0 = today's rate, looked up)
  stakeGbp: 0,                         // compounding stake: each trade spends this £ plus everything the bot has made (or lost) since stakeFrom (0 = off)
  stakeFrom: '',                       // New York date the stake started counting profits from
  posPct: 0,                           // size each trade as this % of the paper account's equity, so it compounds (0 = off)
  lossPct: 0,                          // stop for the day after losing this % of the account (0 = use the $ limit)
  pillars: 0,                          // 0 = every stock rule must pass; 3 = any 3 of the 5 pillars (price, up %, rel vol, float, news)
  preChg: 0,                           // up % needed in pre-market (0 = same as in regular hours)
};

// --- candles and indicators, worked out the same way as Tapeline's 1 and 5 minute charts ---
// (VWAP restarts each New York day and includes premarket; the 9 EMA runs on the candle closes)
// New York date of a time. Cached per hour (New York midnight always falls on the hour), because working out
// a time zone is slow and indicators() asks for every candle
const etDayCache = new Map();
const etDay = ms => {
  const h = Math.floor(ms / 3600e3); let d = etDayCache.get(h);
  if (d === undefined) { d = new Date(h * 3600e3).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); if (etDayCache.size > 5000) etDayCache.clear(); etDayCache.set(h, d); }
  return d;
};
function oneMinute(bars, mins = 1) {
  const sec = mins * 60;
  const out = [];
  for (const b of bars) {
    const t = Math.floor(b.time / sec) * sec, last = out[out.length - 1];
    if (last && last.time === t) { last.high = Math.max(last.high, b.high); last.low = Math.min(last.low, b.low); last.close = b.close; last.volume += b.volume; }
    else out.push({ time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume });
  }
  return out;
}
function indicators(m) {
  let pv = 0, vv = 0, day = null, e = null;
  return m.map(b => {
    const d = etDay(b.time * 1000); if (d !== day) { day = d; pv = 0; vv = 0; }
    pv += (b.high + b.low + b.close) / 3 * b.volume; vv += b.volume;
    e = e == null ? b.close : e + (b.close - e) * 0.2; // 2/(9+1)
    return { ...b, day: d, vwap: vv ? pv / vv : b.close, ema: e };
  });
}

// --- strategies ---
// Each gets (candles with vwap/ema, stock) and returns { entry, stop, target, unit } to buy, or { skip }.
const STRATEGIES = {
  emaVwap: { name: '9 EMA / VWAP cross ("Fashionably Late")',
    about: 'After a stock turns off its low of day and climbs back to VWAP, buys the moment the 9 EMA crosses above VWAP. Target: one unit (low of day to the cross) above. Stop: a third of a unit below. Skips it if the 9 EMA went flat; sells if it goes nowhere for 15 minutes.',
    check(c, s, mins = 1) {
      const n = c.length; if (n < 12) return { skip: 'not enough candles' };
      // the same rules in minutes, so they mean the same on 1 and 5 minute candles
      const bars = m => Math.max(2, Math.round(m / mins));
      const cur = c[n - 1], prev = c[n - 2];
      // the cross, as it happens (no waiting for the candle to close)
      if (!(prev.ema <= prev.vwap && cur.ema > cur.vwap)) return { skip: 'no cross' };
      // today's regular session low, and it came before the climb back
      // (in pre-market, where there is no regular session yet, the low since 04:00 New York)
      const pre = etMin(cur.time * 1000) < 570;
      const today = c.filter(b => b.day === cur.day && (pre || etMin(b.time * 1000) >= 570));
      if (today.length < bars(10)) return { skip: 'too early in the day' };
      let lo = Infinity, loI = -1; today.forEach((b, i) => { if (b.low < lo) { lo = b.low; loI = i; } });
      if (loI > today.length - 1 - bars(5)) return { skip: 'low of day is too recent, no turn yet' };
      if (!(today[loI].vwap > lo)) return { skip: 'low was not under VWAP' };
      // a flat 9 EMA means the momentum stalled: it must have risen over the last 5 candles, most of them up
      const k = mins >= 5 ? 3 : 5, e5 = c.slice(-(k + 1)).map(b => b.ema); let ups = 0; for (let i = 1; i < e5.length; i++) if (e5[i] > e5[i - 1]) ups++;
      if (ups < k - 1 || (e5[k] / e5[0] - 1) < 0.002) return { skip: '9 EMA flat into the cross' };
      const entry = s.price, unit = entry - lo;
      if (!(entry >= cur.vwap)) return { skip: 'price under VWAP' };
      if (unit / entry < 0.01) return { skip: 'move off the low too small' };
      return { entry, unit, stop: entry - unit / 3, target: entry + unit,
        why: { low: lo, lowAt: today[loI].time * 1000, ema: cur.ema, vwap: cur.vwap, prevEma: prev.ema, prevVwap: prev.vwap, emaRise: (e5[k] / e5[0] - 1) * 100, candles: mins } };
    } },
};
const etMin = ms => etParts(ms).min;

function startBot({ engine, getSettings, saveSettings, log, getBars, dataDir, key = 'bot', tag = 'tlb', defaults = DEFAULTS, strategies = STRATEGIES, api = '/api/bot', label = 'Bot', crossAlerts = true, tradesFile = 'bot-trades.json' }) {
  const TAG = tag + '-', XTAG = tag + 'x-', STAG = tag + 's-';
  const isBot = id => id.startsWith(TAG) || id.startsWith(XTAG) || id.startsWith(STAG);
  const STRATEGIES = strategies, DEFAULTS = defaults;
  // why each trade was taken (the numbers at the moment of the cross), kept in bot-trades.json by order id
  const fs = require('fs'), path = require('path');
  const whyFile = dataDir ? path.join(dataDir, tradesFile) : null;
  let reasons = {};
  try { if (whyFile) reasons = JSON.parse(fs.readFileSync(whyFile, 'utf8')); } catch {}
  const saveReasons = () => { if (!whyFile) return; try { fs.writeFileSync(whyFile + '.tmp', JSON.stringify(reasons)); fs.renameSync(whyFile + '.tmp', whyFile); } catch (e) { log('Bot: could not save trade notes: ' + e.message); } };
  // the stop setting: the strategy's own stop (a third of the move), half the move, or just under the low of day
  const placeStop = (d, c) => { if (d.skip) return d; if (c.stopAt === 'lod' && d.why && d.why.low) d.stop = d.why.low * 0.998; else if (c.stopAt === 'half') d.stop = d.entry - d.unit / 2; return d; };
  const cfg = () => { const s = getSettings(); s[key] = Object.assign({}, DEFAULTS, s[key] || {}); return s[key]; };
  // £ -> $ for the £ settings: today's rate (looked up once an hour), or the one typed in Settings
  const fxs = { rate: 1.33, at: 0, live: false };
  async function fxRate() {
    const c = cfg(); if (c.fx > 0) return c.fx;
    if (Date.now() - fxs.at > 3600e3) {
      fxs.at = Date.now();
      try { const r = await fetch('https://api.frankfurter.dev/v1/latest?base=GBP&symbols=USD', { signal: AbortSignal.timeout(8000) }); const j = await r.json(); if (j && j.rates && j.rates.USD > 0.5) { fxs.rate = j.rates.USD; fxs.live = true; } } catch {}
    }
    return fxs.rate;
  }
  const fx = () => { const c = cfg(); return c.fx > 0 ? c.fx : fxs.rate; };
  const equity = () => st.account && +st.account.equity > 0 ? +st.account.equity : null;
  const lossLimit = c => c.maxLossGbp > 0 ? c.maxLossGbp * fx() : c.lossPct > 0 && equity() ? equity() * c.lossPct / 100 : c.maxLoss;
  const logs = [];
  const note = (msg, kind = 'info') => { logs.unshift({ t: Date.now(), msg, kind }); if (logs.length > 200) logs.pop(); log(label + ': ' + msg); };
  const st = { orders: [], positions: [], account: null, clock: null, error: '', at: 0, busy: new Set(), lastPnl: 0 };
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // --- today's trading hours from Alpaca's calendar (so holidays and early closes count) ---
  // pre-market from session_open (4:00), regular open to close (9:30 to 16:00), after-hours to session_close (20:00), New York time
  const cal = { day: '', d: null, at: 0 };
  async function calendar() {
    const day = etDay(Date.now());
    if (cal.day === day && Date.now() - cal.at < 3600e3) return cal.d;
    const hmin = v => { const m = /^(\d{1,2}):?(\d{2})/.exec(String(v || '')); return m ? +m[1] * 60 + +m[2] : null; };
    try {
      const r = await call('GET', `${PAPER}/v2/calendar?start=${day}&end=${day}`), x = (r || []).find(x => x.date === day);
      cal.d = x ? { open: hmin(x.open), close: hmin(x.close), pre: hmin(x.session_open) ?? 240, post: hmin(x.session_close) ?? 1200 } : null;
      cal.at = Date.now();
    } catch { if (cal.day !== day) cal.d = null; cal.at = Date.now() - 3600e3 + 60e3; } // try again in a minute
    cal.day = day;
    return cal.d;
  }
  // 'pre', 'regular', 'post', or null when the market is shut (overnight, weekends, holidays)
  function sessionNow(min = etParts(Date.now()).min) {
    const d = cal.day === etDay(Date.now()) ? cal.d : null;
    if (!d || d.open == null || d.close == null) return null;
    if (min >= d.open && min < d.close) return 'regular';
    if (min >= d.pre && min < d.open) return 'pre';
    if (min >= d.close && min < d.post) return 'post';
    return null;
  }
  // everything is sold 10 minutes before the last session the bot trades in ends (16:00, or 20:00 if it trades after-hours)
  function flatAt(c = cfg()) { const d = cal.d, end = d ? (c.endET > d.close ? d.post : d.close) - 10 : 950; return c.flatET > 0 ? Math.min(end, c.flatET) : end; }

  const H = () => { const s = getSettings(); return { 'APCA-API-KEY-ID': s.alpacaKey, 'APCA-API-SECRET-KEY': s.alpacaSecret, 'Content-Type': 'application/json' }; };
  async function call(method, url, body) {
    let r;
    try { r = await fetch(url, { method, headers: H(), body: body ? JSON.stringify(body) : undefined }); }
    catch { throw new Error(`can't reach ${new URL(url).host}`); }
    const text = await r.text();
    if (r.status === 401 || r.status === 403) throw new Error('Alpaca paper trading rejected the keys. The bot only works with paper keys.');
    if (!r.ok) { let m = text; try { m = JSON.parse(text).message || text; } catch {} throw new Error(`Alpaca ${r.status}: ${String(m).slice(0, 200)}`); }
    return text ? JSON.parse(text) : null;
  }
  const ready = () => { const s = getSettings(); return s.feed === 'alpaca' && s.paper && s.alpacaKey && s.alpacaSecret; };
  const why = () => { const s = getSettings(); return !(s.alpacaKey && s.alpacaSecret) ? 'Add your Alpaca keys in Settings.' : !s.paper ? 'The bot only trades paper accounts. Tick "These are paper trading keys" in Settings.' : s.feed !== 'alpaca' ? 'Switch Settings to Alpaca live data (the bot ignores the demo feed).' : ''; };

  // today's bot orders (entries with their stop and target legs, plus bot exits), positions and account
  // midnight New York today, so "today" means the US trading day (it used to be the last 20 hours, which in the
  // UK morning cut off the buys of the previous afternoon but kept their sells, showing them as pure profit)
  function todayStart() { const now = Date.now(), d = new Date(now); return new Date(now - etParts(now).min * 60e3 - d.getUTCSeconds() * 1000 - d.getUTCMilliseconds()).toISOString(); }
  async function refresh() {
    if (!ready()) return;
    calendar().catch(() => {});
    try {
      const [orders, positions, account, clock] = await Promise.all([
        call('GET', `${PAPER}/v2/orders?status=all&nested=true&limit=500&after=${todayStart()}`),
        call('GET', `${PAPER}/v2/positions`), call('GET', `${PAPER}/v2/account`),
        Date.now() - (st.clockAt || 0) > 60e3 ? call('GET', `${PAPER}/v2/clock`) : Promise.resolve(st.clock)]);
      if (clock !== st.clock) st.clockAt = Date.now();
      Object.assign(st, { orders: orders.filter(o => isBot(o.client_order_id)), positions, account, clock, error: '', at: Date.now() });
    } catch (e) { st.error = e.message; }
  }

  // P&L of the bot's own trades today: money in minus money out, plus what it still holds at the current price
  function summary() {
    const by = new Map();
    const fills = o => { const q = +o.filled_qty || 0; if (!q) return; const x = by.get(o.symbol) || { sym: o.symbol, held: 0, cash: 0, buys: 0 }; const v = q * +o.filled_avg_price; if (o.side === 'buy') { x.held += q; x.cash -= v; x.buys++; } else { x.held -= q; x.cash += v; } by.set(o.symbol, x); };
    const seen = new Set();
    for (const o of st.orders) for (const x of [o, ...(o.legs || [])]) { if (seen.has(x.id)) continue; seen.add(x.id); fills(x); }
    let pnl = 0;
    const rows = [...by.values()].map(x => {
      const p = st.positions.find(p => p.symbol === x.sym);
      const px = p ? +p.current_price : 0, held = Math.max(0, x.held), v = x.cash + held * px;
      pnl += v; return { sym: x.sym, held, price: px, pnl: v };
    });
    const entries = st.orders.filter(o => o.client_order_id.startsWith(TAG));
    const taken = entries.filter(o => +o.filled_qty > 0 || ['new', 'accepted', 'pending_new', 'partially_filled'].includes(o.status));
    return { pnl, rows, trades: taken.length, symbols: new Set(taken.map(o => o.symbol)) };
  }

  // --- which stocks to watch ---
  // the day's biggest % gainers right now, in the bot's price range, with at least 100k shares traded today
  function gainerRanks(c) {
    return new Map([...engine.S.values()].filter(s => s.price && s.prev && s.price >= c.minPrice && s.price <= c.maxPrice && (s.vol || 0) >= 1e5)
      .sort((x, y) => y.price / y.prev - x.price / x.prev).map((s, i) => [s.sym, i + 1]));
  }
  // the 5 pillars for one stock right now: price in range (always, it's the bot's range), up %, relative volume,
  // float (unknown counts as not met), news in the last 24 hours
  function pillarsOf(s, c) {
    const pre = etParts(Date.now()).min < 570, chg = (s.price / s.prev - 1) * 100, needChg = pre && c.preChg > 0 ? Math.max(c.minChg, c.preChg) : c.minChg, rv = engine.rvol(s) || 0;
    const list = [
      { k: 'price', ok: s.price >= c.minPrice && s.price <= c.maxPrice, t: `$${s.price}` },
      { k: 'up', ok: chg >= needChg, t: `up ${chg.toFixed(0)}% (needs ${needChg}%)` },
      { k: 'rv', ok: rv >= c.minRv, t: `rel vol ${rv.toFixed(1)}x (needs ${c.minRv}x)` },
      { k: 'float', ok: !(c.maxFloat > 0) || (s.float != null && s.float <= c.maxFloat * 1e6), t: s.float != null ? `float ${(s.float / 1e6).toFixed(1)}M` : 'float unknown' },
      { k: 'news', ok: !!(s.news && Date.now() - s.news.t < 24 * 3600e3), t: s.news && Date.now() - s.news.t < 24 * 3600e3 ? 'news today' : 'no news' },
    ];
    return { n: list.filter(x => x.ok).length, list };
  }
  function candidates(c) {
    if (c.pillars > 0 && c.universe !== 'watchlist') { // any N of the 5 pillars, from the top gainers in the price range
      const g = gainerRanks(c), top = c.topGainers > 0 ? c.topGainers : 30;
      return [...g.entries()].filter(([, r]) => r <= top).map(([sym]) => engine.S.get(sym)).filter(s => s && pillarsOf(s, c).n >= c.pillars);
    }
    if (c.universe === 'watchlist') {
      const list = String(c.watchlist || '').toUpperCase().split(/[^A-Z.]+/).filter(Boolean);
      return list.map(sym => engine.S.get(sym)).filter(s => s && s.price && s.prev);
    }
    const g = c.topGainers > 0 ? gainerRanks(c) : null;
    const minRv = c.universe === 'active' ? 2 : c.minRv, minChg = c.universe === 'active' ? -Infinity : c.minChg;
    return [...engine.S.values()].filter(s => s.price && s.prev && s.price >= c.minPrice && s.price <= c.maxPrice
      && (s.price / s.prev - 1) * 100 >= minChg && engine.rvol(s) >= minRv)
      .sort((x, y) => engine.rvol(y) - engine.rvol(x)).slice(0, 30)
      .filter(s => !g || (g.get(s.sym) || 1e9) <= c.topGainers);
  }

  // --- looking for setups, every 2 seconds while the bot is on and in its time window ---
  const seenCross = new Map(); // stock -> minute of the last cross acted on, so one cross = one decision
  async function scan() {
    const c = cfg();
    if (!c.on || !ready()) return;
    const { min } = etParts(Date.now()), ses = sessionNow(min);
    if (!ses || min < c.startET || min >= c.endET || min >= flatAt(c) - 5) return;
    const sum = summary();
    await fxRate();
    if (sum.pnl <= -lossLimit(c) || sum.trades >= c.maxTrades) return;
    if (c.maxOpen > 0 && sum.rows.filter(r => r.held > 0).length >= c.maxOpen) return;
    if (c.maxLosers > 0 && (await losersToday()) >= c.maxLosers) return;
    const strat = STRATEGIES[c.strategy] || STRATEGIES.emaVwap;
    for (const s of candidates(c)) {
      if (st.busy.has(s.sym) || s.halted) continue;
      let bars; try { bars = await getBars(s.sym); } catch { continue; }
      const m = indicators(oneMinute(bars, c.candle));
      if (!m.length) continue;
      const d = placeStop(strat.check(m, s, c.candle), c);
      if (d.skip) continue;
      const minute = m[m.length - 1].time;
      if (seenCross.get(s.sym) === minute) continue;
      seenCross.set(s.sym, minute);
      // the setup is there: now the safety checks
      const skip = r => note(`${s.sym} ${d.said || 'crossed'} but skipped: ${r}`, 'skip');
      if (!(c.pillars > 0) && c.maxFloat > 0 && s.float != null && s.float > c.maxFloat * 1e6) { skip(`float ${(s.float / 1e6).toFixed(1)}M is over ${c.maxFloat}M`); continue; }
      if (s.news && s.news.bad && Date.now() - s.news.t < 3 * 864e5) { skip('recent offering or dilution headline'); continue; }
      if (!(c.pillars > 0) && c.needNews && !(s.news && Date.now() - s.news.t < 24 * 3600e3)) { skip('no news in the last 24 hours'); continue; }
      const now = summary();
      if (now.trades >= c.maxTrades) { skip(`already ${now.trades} trades today`); return; }
      if (c.oneTradePerStock && now.symbols.has(s.sym)) { skip('already traded it today'); continue; }
      if (c.maxOpen > 0 && now.rows.filter(r => r.held > 0).length >= c.maxOpen) { skip(`already ${c.maxOpen} trade${c.maxOpen > 1 ? 's' : ''} open`); return; }
      if (st.positions.some(p => p.symbol === s.sym)) { skip('already holding it'); continue; }
      st.busy.add(s.sym);
      try { await enter(s.sym, d, c, s, ses); }
      catch (e) { note(`Could not buy ${s.sym}: ${e.message}`, 'err'); }
      finally { setTimeout(() => st.busy.delete(s.sym), 60e3); }
    }
  }

  const tick = p => p >= 1 ? 0.01 : 0.0001;
  const rnd = (p, dir) => { const t = tick(p); return +(dir > 0 ? Math.ceil(p / t - 1e-9) * t : Math.floor(p / t + 1e-9) * t).toFixed(p >= 1 ? 2 : 4); };

  async function enter(sym, d, c, s, ses = 'regular') {
    const ext = ses !== 'regular';
    const q = await call('GET', `${DATA}/v2/stocks/${sym}/quotes/latest?feed=${getSettings().alpacaFeed === 'iex' ? 'iex' : 'sip'}`);
    const bid = +q.quote.bp, ask = +q.quote.ap;
    const said = d.said || 'crossed';
    if (!(bid > 0 && ask > 0)) return note(`${sym} ${said} but skipped: no live quote`, 'skip');
    const spread = (ask - bid) / ask * 100;
    if (spread > c.maxSpread) return note(`${sym} ${said} but skipped: spread ${spread.toFixed(1)}% is too wide`, 'skip');
    const entry = rnd(Math.max(ask, d.entry) * 1.002, 1); // a touch over the ask so it fills straight away
    const stop = rnd(Math.min(d.stop, entry - tick(entry)), -1), dist = entry - stop;
    // target: the strategy's own (one unit above the cross), or a reward:risk multiple of the distance to the stop
    const target = rnd(Math.max(c.targetR > 0 ? entry + c.targetR * dist : d.target, entry + 2 * tick(entry)), 1);
    if (!(dist > 0) || dist / entry > c.maxStopPct / 100) return note(`${sym} ${said} but skipped: stop would be ${(dist / entry * 100).toFixed(1)}% away, too wide`, 'skip');
    if (c.posPct > 0 && !equity()) return note(`${sym} ${said} but skipped: couldn't read the account size`, 'skip');
    const stake = c.stakeGbp > 0 ? await stakeNow(c) : null;
    if (stake != null && !(stake > 0)) return note(`${sym} ${said} but skipped: the stake has run out (£${Math.round(stake)})`, 'skip');
    const qty = stake != null ? Math.floor(stake * fx() / entry) // compounding stake: the starting £ plus the bot's profits so far
      : c.posPct > 0 ? Math.floor(equity() * c.posPct / 100 / entry) // compounding: a % of the account
      : c.posGbp > 0 ? Math.floor(c.posGbp * fx() / entry) : Math.min(Math.floor(c.risk / dist), Math.floor(c.maxPos / entry));
    if (qty < 1) return note(`${sym} ${said} but skipped: ${c.posGbp > 0 ? 'position too small for one share' : 'risk too small for one share'}`, 'skip');
    const trailing = c.trail === 'half' || c.trail === 'trail';
    const id = TAG + sym + '-' + Date.now() + (ext ? '-e' : '') + (trailing || ext ? `-r${+dist.toFixed(4)}-t${target}-m${{ half: 'h', trail: 't' }[c.trail] || 'f'}` : '');
    // fixed target: a bracket order (Alpaca holds the stop and the target). Trailing: the entry plus its stop only,
    // and the bot moves that stop up and takes the target itself.
    const body = { symbol: sym, qty: String(qty), side: 'buy', type: 'limit', limit_price: String(entry), time_in_force: 'gtc', client_order_id: id, stop_loss: { stop_price: String(stop) } };
    if (ext) { // pre-market / after-hours: Alpaca only takes a plain limit order, so the bot holds the stop and target itself
      delete body.stop_loss; body.time_in_force = 'day'; body.extended_hours = true;
    } else if (trailing) body.order_class = 'oto'; else { body.order_class = 'bracket'; body.take_profit = { limit_price: String(target) }; }
    const o = await call('POST', `${PAPER}/v2/orders`, body);
    if (s) {
      reasons[id] = { t: Date.now(), sym, ...d.why, price: s.price, prevClose: s.prev, chg: (s.price / s.prev - 1) * 100, rv: engine.rvol(s), float: s.float, hod: s.hod, vol: s.vol,
        pillars: c.pillars > 0 ? pillarsOf(s, c).list.filter(x => x.ok).map(x => x.t).join(', ') : undefined,
        bid, ask, spread, limit: entry, stop, target, qty, risk: qty * dist, unit: d.unit, trail: c.trail, universe: c.universe, session: ses, fx: c.posGbp > 0 ? fx() : undefined,
        news: s.news ? { text: s.news.text, t: s.news.t, cat: s.news.cat, source: s.news.source } : null };
      saveReasons();
    }
    note(`${d.buyNote || '9 EMA crossed VWAP'} on ${sym}: buying ${qty} at up to $${entry}, stop $${stop}, target $${target}${c.trail === 'half' ? ' (sell half there, trail the rest)' : c.trail === 'trail' ? ' (then trailing)' : ''} (${stake != null ? `£${Math.round(stake)} stake (£${c.stakeGbp} + profits since ${c.stakeFrom}), ` : c.posPct > 0 ? `$${Math.round(qty * entry)} position = ${c.posPct}% of the account, ` : c.posGbp > 0 ? `£${Math.round(qty * entry / fx())} position, ` : ''}risk $${(qty * dist).toFixed(0)})${ext ? ` [${SESSION_NAME[ses]}: the bot holds the stop itself]` : ''}`, 'buy');
    st.orders.unshift(o);
    // an entry that hasn't filled in 20 seconds has missed the cross: cancel it
    setTimeout(async () => {
      try { const x = await call('GET', `${PAPER}/v2/orders/${o.id}`); if (+x.filled_qty === 0 && !['filled', 'canceled', 'expired', 'rejected'].includes(x.status)) { await call('DELETE', `${PAPER}/v2/orders/${o.id}`); note(`${sym} didn't fill in 20 seconds, cancelled`, 'skip'); } }
      catch (e) { note(`Couldn't check ${sym} entry: ${e.message}`, 'err'); }
      refresh();
    }, 20e3);
  }

  // time stop: a trade that hasn't gone anywhere after 15 minutes gets sold
  // (the unit is worked out from its own stop and target: target - stop = 4/3 of a unit)
  const timedOut = new Set();
  function timeStops(c) {
    if (!(c.timeStopMins > 0)) return;
    for (const o of st.orders) {
      if (!o.client_order_id.startsWith(TAG) || o.status !== 'filled' || !o.filled_at || timedOut.has(o.id)) continue;
      const legs = o.legs || [], tp = legs.find(l => l.type === 'limit'), sl = legs.find(l => l.type === 'stop'), mt = meta(o.client_order_id);
      if (Date.now() - Date.parse(o.filled_at) < c.timeStopMins * 60e3) continue;
      let unit;
      if (mt) { const lv = stopLevel(o); if (lv == null || lv >= +o.filled_avg_price) continue; unit = Math.max(mt.t - +o.limit_price, mt.r); }
      else { if (!tp || !sl || tp.status === 'filled' || sl.status === 'filled' || tp.status === 'canceled') continue; unit = +tp.limit_price - +o.filled_avg_price; }
      const p = st.positions.find(p => p.symbol === o.symbol);
      if (!p) continue;
      if (+p.current_price < +o.filled_avg_price + unit * 0.25) {
        timedOut.add(o.id);
        flatten(`no progress after ${c.timeStopMins} minutes`, o.symbol).catch(e => note('Time stop failed: ' + e.message, 'err'));
      }
    }
  }

  // --- trailing stop ---
  // For trades bought with a trailing stop:
  //  1. once the price is 1R up (R = what the trade risked per share), the stop goes to breakeven
  //  2. at the target: in "half" mode half the shares are sold there; from then on the stop trails
  //     just under the 9 EMA on the bot's candle size (the video's "is price holding the 9 EMA?"), only ever moving up
  const OPEN = ['new', 'accepted', 'held', 'pending_new', 'pending_replace', 'partially_filled'];
  function openStop(sym) {
    for (const o of st.orders) for (const x of [o, ...(o.legs || [])]) if (x.symbol === sym && x.side === 'sell' && x.type === 'stop' && OPEN.includes(x.status)) return x;
    return null;
  }
  // where a trade's stop is now: Alpaca's stop order if there is one, else the level the bot keeps itself
  // (pre-market / after-hours trades), saved in bot-trades.json so it survives a restart
  function stopLevel(o) {
    const sl = openStop(o.symbol); if (sl) return +sl.stop_price;
    const w = reasons[o.client_order_id]; if (w && w.softStop) return w.softStop;
    const mt = meta(o.client_order_id); return mt ? rnd(+o.limit_price - mt.r, -1) : null;
  }
  function setSoftStop(o, price) { const w = reasons[o.client_order_id] || (reasons[o.client_order_id] = { t: Date.parse(o.submitted_at) || Date.now(), sym: o.symbol }); w.softStop = price; saveReasons(); }
  // a sell that works in every session: market order in regular hours, else a limit order a little under the bid
  async function sellOrder(sym, qty, cid, ses = sessionNow()) {
    const body = { symbol: sym, qty: String(qty), side: 'sell', type: 'market', time_in_force: 'day', client_order_id: cid };
    if (ses !== 'regular') {
      let bid = 0; try { const q = await call('GET', `${DATA}/v2/stocks/${sym}/quotes/latest?feed=${getSettings().alpacaFeed === 'iex' ? 'iex' : 'sip'}`); bid = +q.quote.bp; } catch {}
      const s = engine.S.get(sym), ref = bid > 0 ? bid : s && s.price ? s.price : 0;
      if (!(ref > 0)) throw new Error('no price to sell at');
      Object.assign(body, { type: 'limit', limit_price: String(rnd(ref * 0.99, -1)), extended_hours: true });
    }
    const r = await call('POST', `${PAPER}/v2/orders`, body); st.orders.push(r); return r;
  }
  // sell a whole position now: cancel the bot's open sells on it first (its stop, or an earlier exit that didn't fill)
  const exiting = new Map();
  async function sellNow(sym, qty, reason, tag = '') {
    if (Date.now() - (exiting.get(sym) || 0) < 15e3) return; // one try every 15 seconds
    exiting.set(sym, Date.now());
    const open = [];
    for (const o of st.orders) for (const x of [o, ...(o.legs || [])]) if (x.symbol === sym && x.side === 'sell' && OPEN.includes(x.status)) open.push(x);
    if (open.length) { await Promise.all(open.map(x => call('DELETE', `${PAPER}/v2/orders/${x.id}`).catch(() => {}))); await sleep(1200); }
    try { const r = await sellOrder(sym, qty, XTAG + tag + sym + '-' + Date.now()); note(`Sold ${qty} ${sym} (${reason})${r.type === 'limit' ? ` with a limit at $${r.limit_price}` : ''}`, 'sell'); }
    catch (e) { note(`Could not sell ${sym}: ${e.message}`, 'err'); }
    setTimeout(refresh, 1500);
  }
  // the bot's own watch over every position it holds, every 2 seconds:
  //  - outside regular hours Alpaca won't trigger stops, so the bot sells when the price reaches the stop (or a fixed target)
  //  - a pre-market trade still held at 9:30 gets a real stop order at Alpaca
  async function guard() {
    const ses = sessionNow(); if (!ses) return;
    for (const p of st.positions) {
      const sym = p.symbol, held = +p.qty; if (!(held > 0)) continue;
      const o = st.orders.filter(o => o.symbol === sym && o.client_order_id.startsWith(TAG) && +o.filled_qty > 0).sort((a, b) => Date.parse(b.filled_at || 0) - Date.parse(a.filled_at || 0))[0];
      if (!o) continue; // not the bot's
      const s = engine.S.get(sym), price = s && s.price ? s.price : +p.current_price, sl = openStop(sym), mt = meta(o.client_order_id), lv = stopLevel(o);
      if (ses === 'regular') {
        if (!sl && mt && mt.ext && lv != null && !OPENSELL(sym) && Date.now() - (exiting.get(sym) || 0) > 15e3) {
          if (price <= lv) { await sellNow(sym, held, `stop $${lv} hit`, 'stop-'); continue; }
          try { const r = await call('POST', `${PAPER}/v2/orders`, { symbol: sym, qty: String(held), side: 'sell', type: 'stop', stop_price: String(lv), time_in_force: 'gtc', client_order_id: STAG + sym + '-' + Date.now() }); st.orders.push(r); note(`Market open: put ${sym}'s stop at $${lv} with Alpaca`); }
          catch (e) { note(`Couldn't place ${sym} stop: ${e.message}`, 'err'); }
        }
        continue; // in regular hours Alpaca's stop does the job
      }
      if (lv != null && price <= lv) { await sellNow(sym, held, `stop $${lv} hit, ${SESSION_NAME[ses]}`, 'stop-'); continue; }
      if (mt && mt.m === 'off' && price >= mt.t) { await sellNow(sym, held, `target $${mt.t} hit, ${SESSION_NAME[ses]}`, 'tgt-'); continue; }
      if (!mt) { // a regular-hours bracket trade still open after 16:00: its target too
        const tp = (o.legs || []).find(l => l.type === 'limit');
        if (tp && OPEN.includes(tp.status) && price >= +tp.limit_price) await sellNow(sym, held, `target $${tp.limit_price} hit, ${SESSION_NAME[ses]}`, 'tgt-');
      }
    }
  }
  const OPENSELL = sym => st.orders.some(o => [o, ...(o.legs || [])].some(x => x.symbol === sym && x.side === 'sell' && x.type !== 'stop' && OPEN.includes(x.status)));
  // move a stop: replace it in place, or if Alpaca won't, cancel it and put in a fresh one
  async function moveStop(sl, sym, qty, price) {
    const cid = STAG + sym + '-' + Date.now();
    try { const r = await call('PATCH', `${PAPER}/v2/orders/${sl.id}`, { qty: String(qty), stop_price: String(price), client_order_id: cid }); st.orders.push(r); return r; }
    catch (e) {
      await call('DELETE', `${PAPER}/v2/orders/${sl.id}`).catch(() => {});
      await new Promise(r => setTimeout(r, 1200));
      const r = await call('POST', `${PAPER}/v2/orders`, { symbol: sym, qty: String(qty), side: 'sell', type: 'stop', stop_price: String(price), time_in_force: 'gtc', client_order_id: cid });
      st.orders.push(r); return r;
    }
  }
  const lastMove = new Map(), reached = new Set();
  async function trailStops() {
    for (const o of st.orders) {
      const mt = meta(o.client_order_id);
      if (!mt || mt.m === 'off' || !o.client_order_id.startsWith(TAG) || !(+o.filled_qty > 0) || o.status !== 'filled') continue;
      const sym = o.symbol, pos = st.positions.find(p => p.symbol === sym), sl = openStop(sym), s = engine.S.get(sym);
      // a trade with no stop order is one the bot guards itself (pre-market / after-hours): it moves its own level
      if (!pos || (sl && sl.status === 'pending_replace') || Date.now() - (lastMove.get(sym) || 0) < 10e3 || Date.now() - (exiting.get(sym) || 0) < 15e3) continue;
      if (!sl && !mt.ext) continue;
      if (OPENSELL(sym)) continue; // a sell is already working (half at target, or an exit)
      const price = s && s.price ? s.price : +pos.current_price, entry = +o.filled_avg_price, held = +pos.qty, cur = sl ? +sl.stop_price : stopLevel(o);
      const halfDone = held < +o.filled_qty;
      let want = cur, why = '', qty = held;
      if (price >= entry + mt.r * (cfg().beAtR > 0 ? cfg().beAtR : 1)) { const be = rnd(entry + tick(entry), 1); if (be > want) { want = be; why = 'breakeven'; } }
      if (price >= mt.t) reached.add(o.id);
      if (reached.has(o.id) || halfDone) {
        // sell half at the target (first time only), keeping the stop on the rest
        if (mt.m === 'half' && !halfDone && held >= 2) {
          qty = held - Math.floor(held / 2);
          want = Math.max(want, rnd(entry + tick(entry), 1));
          lastMove.set(sym, Date.now());
          if (sl) await moveStop(sl, sym, qty, want); else setSoftStop(o, want);
          const half = held - qty;
          await sellOrder(sym, half, XTAG + 'half-' + sym + '-' + Date.now());
          note(`${sym} hit its target: sold ${half} shares, trailing the other ${qty} with the stop at $${want}`, 'sell');
          setTimeout(refresh, 1500);
          continue;
        }
        let bars = []; try { bars = await getBars(sym); } catch {}
        const m = indicators(oneMinute(bars, cfg().candle)), e = m.length > 1 ? m[m.length - 2].ema : null; // last finished candle
        if (e) { const tr = rnd(e * 0.995, -1); if (tr > want && tr < price - tick(price)) { want = tr; why = 'trailing under the 9 EMA'; } }
      }
      if (want >= cur + tick(cur) && want < price) {
        lastMove.set(sym, Date.now());
        try {
          if (sl) await moveStop(sl, sym, held, want); else setSoftStop(o, want);
          note(`Moved ${sym} stop up to $${want} (${why})${sl ? '' : ', held by the bot'}`, 'info');
        } catch (err) { note(`Couldn't move ${sym} stop: ${err.message}`, 'err'); }
      }
    }
  }

  // cancel every open bot order, then sell whatever the bot holds
  async function flatten(reason, only) {
    await refresh();
    const open = [];
    for (const o of st.orders) { if (only && o.symbol !== only) continue; if (!['filled', 'canceled', 'expired', 'rejected'].includes(o.status)) open.push(o); for (const l of o.legs || []) if (!['filled', 'canceled', 'expired', 'rejected'].includes(l.status)) open.push(l); }
    await Promise.all(open.map(o => call('DELETE', `${PAPER}/v2/orders/${o.id}`).catch(() => {})));
    const held = summary().rows.filter(r => r.held > 0 && (!only || r.sym === only));
    if (held.length) await new Promise(r => setTimeout(r, 1500)); // let the cancels free up the shares
    for (const r of held) {
      const p = st.positions.find(p => p.symbol === r.sym); if (!p) continue;
      const qty = Math.min(r.held, +p.qty_available || +p.qty);
      try { const o = await sellOrder(r.sym, qty, XTAG + r.sym + '-' + Date.now()); exiting.set(r.sym, Date.now()); note(`Sold ${qty} ${r.sym} (${reason})${o.type === 'limit' ? ` with a limit at $${o.limit_price}` : ''}`, 'sell'); }
      catch (e) { note(`Could not sell ${r.sym}: ${e.message}`, 'err'); }
    }
    if (!open.length && !held.length && !only) note(`Nothing to close (${reason})`);
    setTimeout(refresh, 2000);
  }

  // on start: cancel any entry left waiting from before a restart
  async function cleanup() {
    await refresh();
    for (const o of st.orders) if (o.client_order_id.startsWith(TAG) && +o.filled_qty === 0 && ['new', 'accepted', 'pending_new'].includes(o.status) && Date.now() - Date.parse(o.created_at) > 60e3)
      await call('DELETE', `${PAPER}/v2/orders/${o.id}`).then(() => note(`Cancelled an old unfilled order for ${o.symbol}`), () => {});
  }

  // --- cross alerts for the scanner, whether or not the bot is on ---
  // Every 20 seconds from 04:00 to 20:00 New York, on today's 10 biggest % gainers (100k+ shares traded), it looks at
  // the 5 minute 9 EMA and VWAP: "about to cross" when the 9 EMA is rising and within 1% under VWAP, and "crossed"
  // when it closes the gap. Each fires once per setup, so a stock that keeps hovering doesn't keep beeping.
  const xstate = new Map(); // sym -> { soon: bool, crossedAt: ms }
  async function crossWatch() {
    const now = Date.now(), { min, weekend } = etParts(now);
    if (weekend || min < 240 || min >= 1200) return;
    const top = [...engine.S.values()].filter(s => s.price && s.prev && (s.vol || 0) >= 1e5 && !s.halted)
      .sort((x, y) => y.price / y.prev - x.price / x.prev).slice(0, 10);
    const rows = [];
    for (const s of top) {
      let bars; try { bars = await getBars(s.sym); } catch { continue; }
      const m = indicators(oneMinute(bars, 5));
      if (m.length < 3) continue;
      const cur = m[m.length - 1], prev = m[m.length - 2], x = xstate.get(s.sym) || { soon: false, crossedAt: 0 };
      const below = cur.ema < cur.vwap, gap = (cur.vwap - cur.ema) / cur.vwap;
      rows.push({ sym: s.sym, price: s.price, chg: (s.price / s.prev - 1) * 100, vol: s.vol || 0, ema: cur.ema, vwap: cur.vwap, gap: gap * 100,
        rising: cur.ema > prev.ema, crossedAt: 0, x });
      if (below && gap <= 0.01 && cur.ema > prev.ema && cur.close > cur.ema) {
        if (!x.soon) { x.soon = true; engine.alert(s, 'xsoon', true, { ema: cur.ema, vwap: cur.vwap }); }
      } else if (below && gap > 0.02) x.soon = false;
      if (cur.ema > cur.vwap && prev.ema < prev.vwap && now - x.crossedAt > 30 * 60e3) {
        x.crossedAt = now; x.soon = false; engine.alert(s, 'xcross', true, { ema: cur.ema, vwap: cur.vwap });
      }
      xstate.set(s.sym, x);
    }
    if (xstate.size > 500) xstate.clear();
    // the live "9 EMA vs VWAP" list for the scanner's EMA → VWAP panel
    engine.xwatch = { at: now, rows: rows.map(({ x, ...r }) => ({ ...r, crossedAt: x.crossedAt, soon: x.soon })) };
    engine.emit('xwatch', engine.xwatch);
  }
  let watching = false;
  if (crossAlerts) setInterval(() => { if (watching) return; watching = true; crossWatch().catch(() => {}).finally(() => { watching = false; }); }, 20e3);

  let scanning = false;
  setInterval(() => { if (scanning) return; scanning = true; scan().catch(e => note('Error: ' + e.message, 'err')).finally(() => { scanning = false; }); }, 2000);
  let guarding = false;
  setInterval(() => { if (guarding || !ready() || !st.positions.length) return; guarding = true; guard().catch(e => note('Stop watch error: ' + e.message, 'err')).finally(() => { guarding = false; }); }, 2000);
  let lastFlat = '', warned = false, trailing = false;
  setInterval(async () => {
    const c = cfg();
    // when paused or stopped, keep looking after anything the bot still holds (trailing stops, time stop, end of day)
    if (!c.on && (!ready() || (!summary().rows.some(r => r.held > 0) && Date.now() - st.at < 60e3))) return;
    if (!ready()) { if (!warned) { note(why(), 'err'); warned = true; } return; }
    warned = false;
    await refresh();
    const sum = summary();
    if (sum.pnl <= -lossLimit(c) && st.lastPnl > -lossLimit(c)) note(`Daily loss limit hit ($${(-sum.pnl).toFixed(0)}). No more trades today; open trades keep their stops.`, 'err');
    st.lastPnl = sum.pnl;
    timeStops(c);
    if (!trailing) { trailing = true; trailStops().catch(e => note('Trailing stop error: ' + e.message, 'err')).finally(() => { trailing = false; }); }
    // sell everything 10 minutes before the last session it trades ends, so nothing is held overnight
    // (an after-hours limit sell that hasn't filled is tried again, lower, every 15 seconds until it does)
    const { min } = etParts(Date.now()), day = etDay(Date.now()), ses = sessionNow(min);
    if (ses && min >= flatAt(c)) {
      if (lastFlat !== day) { lastFlat = day; flatten('end of day'); }
      else for (const r of sum.rows) if (r.held > 0) { const p = st.positions.find(p => p.symbol === r.sym); if (p) sellNow(r.sym, +p.qty, 'end of day, again').catch(() => {}); }
    }
  }, 5000);
  if (cfg().on) setTimeout(() => cleanup().catch(() => {}), 5000);

  // --- performance: every bot trade so far, from the paper account's order history ---
  // A trade = one bot entry (buy) and the sells that closed it the same day (its stop, its target,
  // or a bot exit: time stop, Stop button, end of day).
  let histCache = null;
  async function history(maxAge = 60e3) {
    if (histCache && Date.now() - histCache.at < maxAge) return histCache.data;
    const all = [];
    let until = '';
    for (let page = 0; page < 20; page++) {
      const list = await call('GET', `${PAPER}/v2/orders?status=closed&nested=true&limit=500&direction=desc&after=${new Date(Date.now() - 365 * 864e5).toISOString()}${until ? '&until=' + until : ''}`);
      for (const o of list) if (isBot(o.client_order_id)) all.push(o);
      if (list.length < 500) break;
      until = list[list.length - 1].submitted_at;
    }
    const fills = []; // { sym, day, t, side, qty, price, entry: order or null }
    const seen = new Set();
    for (const o of all) {
      for (const x of [o, ...(o.legs || [])]) {
        if (seen.has(x.id) || !(+x.filled_qty > 0)) continue; seen.add(x.id);
        fills.push({ sym: x.symbol, t: Date.parse(x.filled_at), side: x.side, qty: +x.filled_qty, price: +x.filled_avg_price, entry: x === o && o.client_order_id.startsWith(TAG) ? o : null,
          how: x.client_order_id && x.client_order_id.startsWith(STAG) ? 'moved stop' : x.client_order_id && x.client_order_id.includes('-half-') ? 'half at target'
            : x.client_order_id && x.client_order_id.startsWith(XTAG + 'stop-') ? 'stop (held by bot)' : x.client_order_id && x.client_order_id.startsWith(XTAG + 'tgt-') ? 'target'
            : x === o ? (o.client_order_id.startsWith(XTAG) ? 'bot exit' : '') : x.type === 'stop' ? 'stop' : 'target' });
      }
    }
    fills.sort((a, b) => a.t - b.t);
    const trades = [], open = new Map();
    for (const f of fills) {
      if (f.side === 'buy' && f.entry) {
        const legs = f.entry.legs || [], sl = legs.find(l => l.type === 'stop'), tp = legs.find(l => l.type === 'limit'), mt = meta(f.entry.client_order_id);
        const stop = mt ? +(+f.entry.limit_price - mt.r).toFixed(4) : sl ? +sl.stop_price : null;
        const tr = { cid: f.entry.client_order_id, sym: f.sym, day: etDay(f.t), in: f.t, qty: f.qty, entry: f.price, stop, target: mt ? mt.t : tp ? +tp.limit_price : null, sold: 0, cash: -f.qty * f.price, out: null, how: '', trail: mt ? mt.m : '' };
        trades.push(tr); open.set(f.sym, tr);
      } else if (f.side === 'sell') {
        const tr = open.get(f.sym); if (!tr) continue;
        let how = f.how;
        if (how === 'moved stop') how = f.price > tr.entry * 1.002 ? 'trailing stop' : 'breakeven stop';
        tr.sold += f.qty; tr.cash += f.qty * f.price; tr.out = f.t; tr.how = tr.how ? tr.how + ', then ' + how : how;
        if (tr.sold >= tr.qty) open.delete(f.sym);
      }
    }
    const data = trades.map(t => {
      const closed = t.sold >= t.qty, pnl = closed ? t.cash : null, risk = t.stop != null ? (t.entry - t.stop) * t.qty : null;
      const w = reasons[t.cid];
      return { why: w && w.price != null ? w : null, session: (w && w.session) || sessionOf(etParts(t.in).min), sym: t.sym, day: t.day, in: t.in, out: closed ? t.out : null, qty: t.qty, entry: t.entry, exit: closed ? (t.cash + t.qty * t.entry) / t.qty : null,
        stop: t.stop, target: t.target, pnl, r: pnl != null && risk > 0 ? pnl / risk : null, how: closed ? t.how : 'open' };
    });
    histCache = { at: Date.now(), data };
    return data;
  }

  // losing trades closed today (for the "stop after N losers" limit)
  // the compounding stake: starting £ plus the £ profit or loss of every closed bot trade since stakeFrom
  async function stakeNow(c = cfg()) {
    if (!(c.stakeGbp > 0)) return null;
    let made = 0;
    try { for (const t of await history(15e3)) if (t.pnl != null && t.day >= (c.stakeFrom || '')) made += t.pnl; } catch {}
    return c.stakeGbp + made / fx();
  }

  async function losersToday() {
    const day = etDay(Date.now());
    try { return (await history(15e3)).filter(t => t.day === day && t.pnl != null && t.pnl < 0).length; } catch { return 0; }
  }

  // --- "Why not?": check one stock against every rule, and replay today's candles to find each cross ---
  async function explain(sym) {
    const c = cfg(), s = engine.S.get(sym), out = { sym, now: [], crosses: [] };
    const add = (rule, ok, detail) => out.now.push({ rule, ok, detail });
    if (!s || !s.price || !s.prev) {
      add('Tapeline is tracking it', false, `Tapeline isn't streaming ${sym}. It only tracks stocks from $${getSettings().minPrice} to $${getSettings().maxPrice} (Settings), and it needs a previous close.`);
      return out;
    }
    const chg = (s.price / s.prev - 1) * 100, rv = engine.rvol(s);
    if (c.universe === 'watchlist') add('On your watchlist', String(c.watchlist || '').toUpperCase().split(/[^A-Z.]+/).includes(sym), c.watchlist || 'Watchlist is empty');
    else {
      add('Price in range', s.price >= c.minPrice && s.price <= c.maxPrice, `$${s.price < 1 ? s.price.toFixed(4) : s.price.toFixed(2)} (bot range $${c.minPrice} to $${c.maxPrice})`);
      if (c.universe !== 'active') add('Up enough today', chg >= c.minChg, `${chg.toFixed(1)}% now (needs ${c.minChg}%+)`);
      const needRv = c.universe === 'active' ? 2 : c.minRv;
      add('Relative volume', rv >= needRv, `${rv ? rv.toFixed(1) : '?'}x now (needs ${needRv}x+)`);
      const list = candidates(c), rank = list.findIndex(x => x.sym === sym);
      if (c.topGainers > 0) { const g = gainerRanks(c).get(sym); add(`One of the top ${c.topGainers} gainers`, !!g && g <= c.topGainers, g ? `#${g} by % up right now` : 'Not ranked (under 100k shares traded today)'); }
      add('In the 30 stocks the bot watches', rank >= 0, rank >= 0 ? `#${rank + 1} by relative volume` : 'Not in the top 30 by relative volume right now');
    }
    if (c.maxFloat > 0) add('Float', s.float == null || s.float <= c.maxFloat * 1e6, s.float ? `${(s.float / 1e6).toFixed(1)}M (limit ${c.maxFloat}M)` : 'unknown (allowed)');
    if (s.news && s.news.bad && Date.now() - s.news.t < 3 * 864e5) add('No offering news', false, s.news.text);
    if (c.needNews) add('News in the last 24 hours', !!(s.news && Date.now() - s.news.t < 24 * 3600e3), s.news ? s.news.text : 'No headline');
    if (s.halted) add('Not halted', false, 'Halted right now');
    if (summary().symbols.has(sym)) add('Not already traded today', false, 'The bot already traded it today (one trade per stock a day)');
    // replay today's candles. Done in steps that hand back to the server every 20 minutes of data, and one check
    // at a time, so a long day of candles never stalls the live bot or the web server.
    let raw = [];
    try { raw = oneMinute(await getBars(sym), 1); } catch (e) { out.error = 'Could not load its candles: ' + e.message; return out; }
    const strat = STRATEGIES[c.strategy] || STRATEGIES.emaVwap, today = etDay(Date.now());
    const firstToday = raw.findIndex(b => etDay(b.time * 1000) === today);
    if (firstToday < 0) return out;
    raw = raw.slice(Math.max(0, firstToday - 300)); // today plus a few hours before, to warm up the 9 EMA
    const sec = c.candle * 60, C = oneMinute(raw, c.candle); // finished candles; the one being built is added per minute
    let lastKey = '', k = 0;
    for (let i = 0; i < raw.length; i++) {
      if (i % 20 === 19) await new Promise(r => setImmediate(r));
      const t = raw[i].time * 1000, min = etParts(t).min, bucket = Math.floor(raw[i].time / sec) * sec;
      while (k < C.length && C[k].time < bucket) k++;
      if (etDay(t) !== today || min < 240 || min >= 1200) continue;
      let j = i; while (j > 0 && Math.floor(raw[j - 1].time / sec) * sec === bucket) j--;
      const m = indicators(C.slice(0, k).concat(oneMinute(raw.slice(j, i + 1), c.candle)));
      const pv = m[m.length - 2], cv = m[m.length - 1];
      if (!(pv && pv.ema <= pv.vwap && cv.ema > cv.vwap)) continue; // no cross on this candle: nothing to check
      const d = placeStop(strat.check(m, { price: raw[i].close }, c.candle), c);
      if (d.skip === 'no cross' || d.skip === 'not enough candles') continue;
      const cur = m[m.length - 1], pctUp = (raw[i].close / s.prev - 1) * 100;
      let reason = d.skip || 'Setup passed: the bot would have bought here if it was in its 30 stocks and under its daily limits', ok = !d.skip;
      if (ok && (min < c.startET || min >= c.endET)) { ok = false; reason = 'Setup passed, but outside the bot\'s trading hours'; }
      else if (ok && c.universe === 'movers' && pctUp < c.minChg) { ok = false; reason = `Setup passed, but it was only up ${pctUp.toFixed(1)}% then (needs ${c.minChg}%+)`; }
      else if (ok && d.entry > 0 && (d.entry - d.stop) / d.entry > 0.08) { ok = false; reason = `Setup passed, but the stop would have been ${((d.entry - d.stop) / d.entry * 100).toFixed(1)}% below the price (the bot skips anything over 8%: the low of day was too far down)`; }
      const key = String(cur.time); // one line per candle
      if (key === lastKey) continue;
      lastKey = key;
      out.crosses.push({ t, ok, reason, price: raw[i].close, ema: cur.ema, vwap: cur.vwap, up: pctUp, session: sessionOf(min) });
    }
    return out;
  }

  let whyQueue = Promise.resolve();
  async function handle(req, res, p, readBody, json) {
    if (p === api + '/why') {
      if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
      const sym = String(new URL(req.url, 'http://x').searchParams.get('sym') || '').toUpperCase().replace(/[^A-Z.]/g, '').slice(0, 8);
      if (!sym) { json(res, 400, { error: 'Type a ticker' }); return true; }
      const run = whyQueue.then(() => explain(sym)); whyQueue = run.catch(() => {}); // one check at a time
      try { json(res, 200, await run); } catch (err) { json(res, 500, { error: err.message }); }
      return true;
    }
    if (p === api + '/history') {
      if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
      if (!ready()) { json(res, 400, { error: why() }); return true; }
      try { json(res, 200, { trades: await history() }); } catch (e) { json(res, 502, { error: e.message }); }
      return true;
    }
    if (p !== api) return false;
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    if (req.method === 'POST') {
      let b; try { b = JSON.parse(await readBody(req)); } catch { json(res, 400, { error: 'bad request' }); return true; }
      const c = cfg();
      if (b.settings) for (const k of Object.keys(DEFAULTS)) {
        if (k === 'on') continue;
        const v = b.settings[k]; if (v === undefined || (v === '' && k !== 'watchlist')) continue;
        if (typeof DEFAULTS[k] === 'number' && isFinite(+v) && +v >= 0) c[k] = +v;
        if (typeof DEFAULTS[k] === 'boolean') c[k] = !!v;
        if (k === 'strategy' && STRATEGIES[v]) c[k] = v;
        if (k === 'universe' && ['movers', 'active', 'watchlist'].includes(v)) c[k] = v;
        if (k === 'trail' && ['off', 'half', 'trail'].includes(v)) c[k] = v;
        if (k === 'stopAt' && ['third', 'half', 'lod'].includes(v)) c[k] = v;
        if (k === 'candle') c[k] = +v === 1 ? 1 : 5;
        if (k === 'watchlist' && typeof v === 'string') c[k] = v.toUpperCase().slice(0, 300);
      }
      if (!(c.stakeGbp > 0)) c.stakeFrom = '';
      if (c.stakeGbp > 0 && !c.stakeFrom) c.stakeFrom = etDay(Date.now()); // the stake counts profits from the day it was switched on
      if (b.action === 'stakeReset') { c.stakeFrom = etDay(Date.now()); note(`Stake restarted at £${c.stakeGbp} from today`); }
      // Alpaca trades 4:00 to 20:00 New York (pre-market, regular, after-hours)
      c.startET = Math.min(Math.max(c.startET, 240), 1195); c.endET = Math.min(Math.max(c.endET, c.startET + 5), 1200);
      if (b.action === 'on') {
        if (!ready()) { json(res, 400, { error: why() }); return true; }
        c.on = true; note('Bot switched on'); cleanup().catch(() => {});
      }
      if (b.action === 'pause') { c.on = false; note('Bot paused: no new trades. Open trades keep their stops and targets.'); }
      if (b.action === 'stop') { c.on = false; note('Stop pressed: cancelling orders and selling everything'); flatten('Stop button').catch(e => note('Stop failed: ' + e.message, 'err')); }
      saveSettings();
    }
    if (Date.now() - st.at > 3000) await refresh();
    const sum = summary();
    let stake = null; if (ready() && cfg().stakeGbp > 0) stake = await stakeNow();
    json(res, 200, { stake, fx: fx(), fxLive: cfg().fx > 0 ? false : fxs.live, losers: cfg().maxLosers > 0 ? await losersToday() : null, lossLimit: lossLimit(cfg()), settings: cfg(), strategies: Object.fromEntries(Object.entries(STRATEGIES).map(([k, v]) => [k, { name: v.name, about: v.about }])),
      ready: !!ready(), why: why(), error: st.error, open: !!(st.clock && st.clock.is_open), session: sessionNow(), flatAt: flatAt(), equity: st.account ? +st.account.equity : null,
      pnl: sum.pnl, trades: sum.trades, rows: sum.rows,
      reasons: Object.fromEntries(st.orders.filter(o => reasons[o.client_order_id]).map(o => [o.client_order_id, reasons[o.client_order_id]])),
      orders: st.orders.slice(0, 50).map(o => ({ id: o.client_order_id, t: o.submitted_at, sym: o.symbol, side: o.side, qty: o.qty, filled: o.filled_qty, avg: o.filled_avg_price, limit: o.limit_price, status: o.status, exit: o.client_order_id.startsWith(XTAG),
        legs: (o.legs || []).map(l => ({ type: l.type, price: l.limit_price || l.stop_price, status: l.status, avg: l.filled_avg_price })) })),
      log: logs.slice(0, 100) });
    return true;
  }
  return { handle };
}

module.exports = { startBot, STRATEGIES, DEFAULTS, oneMinute, indicators };
