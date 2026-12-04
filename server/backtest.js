// Tapeline backtest: replays the bot's strategy on past days of real Alpaca data,
// so settings can be compared before the bot trades them.
// Results are in R (profit or loss divided by what the trade risked), so they don't depend on the risk setting.
//
// Which stocks: for each past day, the biggest gappers at the open (open vs previous close), worked out only
// from what was known at 09:30, so nothing from later in the day leaks into the choice.
// Fills: entry at the close of the 1 minute bar the cross happens in, plus slippage. If a bar touches both the
// stop and the target, the stop is assumed to have come first (the cautious choice).
const { STRATEGIES, oneMinute } = require('./bot');
const { expectedFrac } = require('./engine');

const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';
const SLIP = 0.001; // 0.1% worse on entries and stop exits

// fast New York date and minute-of-day (the time zone offset is looked up once per hour, not per bar)
const offCache = new Map();
function etLocal(ms) {
  const h = Math.floor(ms / 3600e3);
  let off = offCache.get(h);
  if (off == null) {
    const d = new Date(h * 3600e3);
    off = Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC');
    offCache.set(h, off);
  }
  return ms + off;
}
const dayStr = new Map();
const etDay = ms => { const l = etLocal(ms), k = Math.floor(l / 864e5); let v = dayStr.get(k); if (!v) { v = new Date(k * 864e5).toISOString().slice(0, 10); dayStr.set(k, v); } return v; };
const etMin = ms => Math.floor((etLocal(ms) % 864e5) / 60e3);

function startBacktest({ getSettings, log }) {
  const job = { running: false, progress: '', error: '', result: null, at: 0, gen: 0 };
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
    const out = {};
    let token = '';
    do {
      const j = await get(`${DATA}/v2/stocks/bars?symbols=${symbols.map(encodeURIComponent).join(',')}&timeframe=${tf}&start=${start}&end=${end}&limit=10000&adjustment=split&feed=${feed()}&sort=asc${token ? '&page_token=' + token : ''}`);
      for (const [sym, list] of Object.entries(j.bars || {})) (out[sym] = out[sym] || []).push(...list.map(b => ({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v })));
      token = j.next_page_token;
    } while (token);
    return out;
  }

  // --- 1. the days and the gappers on each ---
  async function universe(days, minPrice, maxPrice) {
    job.progress = 'Finding the trading days…';
    const cal = await get(`${PAPER}/v2/calendar?start=${new Date(Date.now() - (days * 1.5 + 20) * 864e5).toISOString().slice(0, 10)}&end=${etDay(Date.now() - 864e5)}`);
    const tradeDays = cal.map(d => d.date).filter(d => d < etDay(Date.now())).slice(-days);
    job.progress = 'Loading the list of stocks…';
    const assets = await get(`${PAPER}/v2/assets?status=active&asset_class=us_equity`);
    const syms = assets.filter(a => a.tradable && ['NASDAQ', 'NYSE', 'AMEX', 'ARCA', 'BATS'].includes(a.exchange) && /^[A-Z]{1,5}$/.test(a.symbol)).map(a => a.symbol);
    const start = new Date(Date.parse(tradeDays[0]) - 40 * 864e5).toISOString().slice(0, 10), end = tradeDays[tradeDays.length - 1] + 'T23:59:59Z';
    const picks = {}; // day -> [{ sym, gap, prev, avgVol }]
    for (const day of tradeDays) picks[day] = [];
    // each batch of daily prices is turned into that day's gappers straight away and then let go,
    // so a year of data never sits in memory at once
    for (let i = 0; i < syms.length; i += 300) {
      job.progress = `Daily prices for all stocks: ${Math.min(100, Math.round(i / syms.length * 100))}%`; job.tick = Date.now();
      const daily = await bars(syms.slice(i, i + 300), '1Day', start, end);
      for (const [sym, list] of Object.entries(daily)) {
        for (let i = 1; i < list.length; i++) {
          const day = etDay(list[i].time * 1000 + 12 * 3600e3);
          if (!picks[day]) continue;
          const prev = list[i - 1].close, open = list[i].open, gap = (open / prev - 1) * 100;
          if (!(open >= minPrice && open <= maxPrice && gap >= 4)) continue;
          let v = 0, n = 0; for (let j = Math.max(0, i - 20); j < i; j++) { v += list[j].volume; n++; }
          const avgVol = v / (n || 1);
          if (avgVol >= 100e3) picks[day].push({ sym, gap, prev, avgVol });
        }
      }
      for (const day of tradeDays) if (picks[day].length > 60) picks[day] = picks[day].sort((a, b) => b.gap - a.gap).slice(0, 25);
    }
    for (const day of tradeDays) picks[day] = picks[day].sort((a, b) => b.gap - a.gap).slice(0, 25);
    return { tradeDays, picks };
  }

  // --- 2. replay one stock's day through the strategy and the exit rules ---
  // Candles and indicators are built once; at each minute the bot's view is the finished candles plus the
  // candle still forming (as live), with its 9 EMA and VWAP carried on from the candle before.
  function prepare(one, mins) {
    const sec = mins * 60, full = indicatorsPV(oneMinute(one, mins));
    const idx = new Map(full.map((c, k) => [c.time, k]));
    return { sec, full, idx };
  }
  function indicatorsPV(m) {
    let pv = 0, vv = 0, day = null, e = null;
    return m.map(b => {
      const d = etDay(b.time * 1000); if (d !== day) { day = d; pv = 0; vv = 0; }
      pv += (b.high + b.low + b.close) / 3 * b.volume; vv += b.volume;
      e = e == null ? b.close : e + (b.close - e) * 0.2;
      return { ...b, day: d, vwap: vv ? pv / vv : b.close, ema: e, pv, vv };
    });
  }
  function viewAt(P, one, i, dayStartK) {
    const b = one[i], t = Math.floor(b.time / P.sec) * P.sec, k = P.idx.get(t);
    let o = b.open, h = b.high, l = b.low, v = 0;
    for (let j = i; j >= 0 && Math.floor(one[j].time / P.sec) * P.sec === t; j--) { const x = one[j]; o = x.open; h = Math.max(h, x.high); l = Math.min(l, x.low); v += x.volume; }
    const prev = P.full[k - 1], day = etDay(t * 1000), same = prev && prev.day === day;
    const pv = (same ? prev.pv : 0) + (h + l + b.close) / 3 * v, vv = (same ? prev.vv : 0) + v;
    const cur = { time: t, open: o, high: h, low: l, close: b.close, volume: v, day, vwap: vv ? pv / vv : b.close, ema: prev ? prev.ema + (b.close - prev.ema) * 0.2 : b.close };
    // quick check first: no cross, no need to build the candle list
    if (!(prev && prev.ema <= prev.vwap && cur.ema > cur.vwap)) return { k, list: null };
    return { k, list: P.full.slice(Math.max(0, Math.min(dayStartK, k) - 12), k).concat([cur]) };
  }
  function replay(one, pick, v, P) {
    const strat = STRATEGIES.emaVwap;
    const dayStartK = P.full.findIndex(c => c.day === pick.day);
    for (let i = 1; i < one.length; i++) {
      const b = one[i], t = b.time * 1000, min = etMin(t);
      if (etDay(t) !== pick.day || min < v.startET || min >= v.endET) continue;
      const price = b.close, chg = (price / pick.prev - 1) * 100;
      if (chg < v.minChg) continue;
      const { list } = viewAt(P, one, i, dayStartK);
      if (!list) continue;
      const d = strat.check(list, { price }, v.candle);
      if (d.skip) continue;
      // where the stop goes: the video's third of a unit under the cross, half a unit, or just under the low of day
      const entry = price * (1 + SLIP);
      const stop0 = v.stop === 'pct5' ? entry * 0.95 : v.stop === 'lod' && d.why && d.why.low ? d.why.low * 0.998 : v.stop === 'half' ? d.entry - d.unit / 2 : d.stop;
      const dist = entry - stop0;
      if (!(dist > 0) || dist / entry > 0.08) continue;
      // one trade per stock per day, like the live bot
      const R = dist, target = v.rr ? entry + v.rr * R : d.target;
      let stop = stop0, held = 1, pnl = 0, how = '', reached = false, half = false, exitT = null, hi = entry, mfe = entry;
      const close = (px, tt) => { pnl += held * (px - entry); held = 0; exitT = tt; };
      for (let j = i + 1; j < one.length; j++) {
        const x = one[j], tt = x.time * 1000, mm = etMin(tt);
        if (etDay(tt) !== pick.day) break;
        mfe = Math.max(mfe, x.high);
        if (x.low <= stop) {
          close(Math.min(stop, x.open) * (1 - SLIP), tt);
          how = (half ? 'half at target, then ' : '') + (stop >= entry ? (reached ? 'trailing stop' : 'breakeven stop') : 'stop'); break;
        }
        if (v.trail === 'j5') {
          // Joshua's rule: at +5% the stop goes to breakeven; at +10% sell half, then trail the rest 5% under the high
          if (x.high >= entry * 1.05 && stop < entry) stop = entry;
          if (!half && x.high >= entry * 1.10) { pnl += 0.5 * (Math.max(entry * 1.10, x.open) - entry); held = 0.5; half = true; reached = true; }
          if (half) { hi = Math.max(hi, x.high); if (hi * 0.95 > stop) stop = hi * 0.95; }
        }
        else if (v.trail === 'p5ema' || v.trail === 'p5pct') {
          // no fixed target: once the trade is up 5%, the stop starts trailing (under the 9 EMA, or 5% under the high)
          if (!reached && x.high >= entry * 1.05) { reached = true; if (stop < entry) stop = entry; }
          if (reached) {
            if (v.trail === 'p5pct') { hi = Math.max(hi, x.high); if (hi * 0.95 > stop) stop = hi * 0.95; }
            else { const k = P.idx.get(Math.floor(x.time / P.sec) * P.sec), e = k > 0 ? P.full[k - 1].ema : null; if (e && e * 0.995 > stop && e * 0.995 < x.close) stop = e * 0.995; }
          }
        }
        else if (v.trail === 'be1') {
          // breakeven once up 1R, fixed target
          if (x.high >= entry + R && stop < entry) stop = entry;
          if (x.high >= target) { close(Math.max(target, x.open), tt); how = 'target'; break; }
        }
        else if (v.trail === 'tr1' || v.trail === 'tr2') {
          // no target: once up 1R (or 2R), the stop trails 1R under the highest price since the buy
          hi = Math.max(hi, x.high);
          if (hi >= entry + (v.trail === 'tr1' ? 1 : 2) * R) { reached = true; if (hi - R > stop) stop = hi - R; }
        }
        else if (v.trail === 'half2') {
          // sell half at 2R and move the stop to breakeven, then trail the rest 1R under the high
          if (!half && x.high >= entry + 2 * R) { pnl += 0.5 * (Math.max(entry + 2 * R, x.open) - entry); held = 0.5; half = true; reached = true; if (stop < entry) stop = entry; }
          if (half) { hi = Math.max(hi, x.high); if (hi - R > stop) stop = hi - R; }
        }
        else if (v.trail === 'off') { if (x.high >= target) { close(Math.max(target, x.open), tt); how = 'target'; break; } }
        else {
          if (x.high >= entry + R && stop < entry) stop = entry;
          if (x.high >= target && !reached) {
            reached = true;
            if (v.trail === 'half') { pnl += 0.5 * (Math.max(target, x.open) - entry); held = 0.5; half = true; }
          }
          if (reached) {
            const k = P.idx.get(Math.floor(x.time / P.sec) * P.sec), e = k > 0 ? P.full[k - 1].ema : null;
            if (e && e * 0.995 > stop && e * 0.995 < x.close) stop = e * 0.995;
          }
        }
        if (v.timeStopMins > 0 && stop < entry && tt - t >= v.timeStopMins * 60e3 && x.close < entry + 0.75 * R) { close(x.close, tt); how = 'time stop'; break; }
        if (mm >= (v.endET > 960 ? 1190 : 950)) { close(x.close, tt); how = (half ? 'half at target, then ' : '') + 'end of day'; break; }
      }
      if (held > 0) { const last = one.filter(x => etDay(x.time * 1000) === pick.day).pop(); close(last.close, last.time * 1000); how = (half ? 'half at target, then ' : '') + 'end of day'; }
      return [{ day: pick.day, sym: pick.sym, t, tmin: min, entry, stop: stop0, target, r: pnl / R, how, price, chg, gap: pick.gap, mfeR: (mfe - entry) / R, pct: R / entry, emaRise: d.why ? d.why.emaRise : null, vwapGap: (price / list[list.length - 1].vwap - 1) * 100, mins: exitT ? Math.round((exitT - t) / 60e3) : null }];
    }
    return [];
  }

  // --- 3. the whole study ---
  const VARIANTS = [];
  for (const candle of [5, 1]) for (const trail of ['half', 'trail', 'off']) VARIANTS.push({ candle, trail, stop: 'third', hours: 'all' });
  // stop and time tests, on 5 minute candles with a fixed target: where the stop goes, and only trading 10:00-10:45 New York
  for (const stop of ['third', 'half', 'lod']) for (const hours of ['all', 'early']) if (stop !== 'third' || hours !== 'all') VARIANTS.push({ candle: 5, trail: 'off', stop, hours, test: true });
  // exit tests, on the current settings (5 minute candles, stop under the low of day, 10:00-10:45 New York):
  // no 15 minute time stop, and trailing once a trade is up 5% instead of a fixed target
  VARIANTS.push({ candle: 5, trail: 'off', stop: 'lod', hours: 'early', exit: 'noTime', timeStopMins: 0 });
  VARIANTS.push({ candle: 5, trail: 'p5ema', stop: 'lod', hours: 'early', exit: 'p5ema', timeStopMins: 0 });
  VARIANTS.push({ candle: 5, trail: 'p5pct', stop: 'lod', hours: 'early', exit: 'p5pct', timeStopMins: 0 });
  VARIANTS.push({ candle: 5, trail: 'p5ema', stop: 'lod', hours: 'early', exit: 'p5emaTime' });
  // 5% stop, breakeven at +5%, half off at +10%, trail the rest 5% under the high (and the same exits with the low of day stop)
  VARIANTS.push({ candle: 5, trail: 'j5', stop: 'pct5', hours: 'early', exit: 'j5', timeStopMins: 0 });
  VARIANTS.push({ candle: 5, trail: 'j5', stop: 'lod', hours: 'early', exit: 'j5lod', timeStopMins: 0 });
  // reward:risk targets: the target is 2x or 3x the distance to the stop
  for (const rr of [2, 3]) {
    VARIANTS.push({ candle: 5, trail: 'off', stop: 'lod', hours: 'early', exit: 'rr' + rr, rr });
    VARIANTS.push({ candle: 5, trail: 'off', stop: 'lod', hours: 'early', exit: 'rr' + rr + 'noTime', rr, timeStopMins: 0 });
  }
  // whole-day test (asked for 2026-12-04): the current bot settings traded from 04:00 pre-market to 20:00 after hours
  const EXT = [
    { candle: 5, trail: 'off', stop: 'lod', hours: 'ext', ext: 'ext', rr: 3, timeStopMins: 0 },
    { candle: 5, trail: 'off', stop: 'lod', hours: 'early', ext: 'early', rr: 3, timeStopMins: 0 },
    // exit tests on the bot's window (asked for 2026-12-04): bigger targets, breakeven, trailing stops, half off at 2R
    ...[['rr4', 'off', 4], ['rr5', 'off', 5], ['be1', 'be1', 3], ['tr1', 'tr1', 0], ['tr2', 'tr2', 0], ['half2', 'half2', 0]]
      .map(([name, trail, rr]) => ({ candle: 5, trail, stop: 'lod', hours: 'early', ext: 'x-' + name, rr: rr || undefined, timeStopMins: 0 })),
    // the same settings on 1 minute candles
    { candle: 1, trail: 'off', stop: 'lod', hours: 'early', ext: 'x-1min', rr: 3, timeStopMins: 0 },
  ];
  const WINDOWS = { all: [570, 930], early: [600, 645], ext: [240, 1200] };
  function stats(list) {
    const n = list.length, w = list.filter(t => t.r > 0), l = list.filter(t => t.r <= 0);
    const gw = w.reduce((a, t) => a + t.r, 0), gl = -l.reduce((a, t) => a + t.r, 0), tot = gw - gl;
    return { n, win: n ? w.length / n : null, avgR: n ? tot / n : null, totalR: tot, pf: gl > 0 ? gw / gl : (gw > 0 ? 99 : null), avgWin: w.length ? gw / w.length : null, avgLoss: l.length ? -gl / l.length : null };
  }
  const bucket = (list, key, edges, label) => edges.slice(0, -1).map((lo, i) => { const hi = edges[i + 1]; return { label: label(lo, hi), ...stats(list.filter(t => t[key] >= lo && t[key] < hi)) }; });

  async function run(opts) {
    const s = getSettings(), c = Object.assign({}, s.bot || {});
    const days = Math.min(250, Math.max(5, +opts.days || 20)); // up to a year of trading days
    const gen = ++job.gen, mine = () => gen === job.gen;
    job.running = true; job.error = ''; job.result = null; job.at = Date.now(); job.tick = Date.now();
    try {
      const { tradeDays, picks } = await universe(days, 1, 50);
      // the whole session (09:30-15:30), not just the bot's window, so the time-of-day table shows which hours work
      const base = { startET: 570, endET: 930, timeStopMins: c.timeStopMins ?? 15, minChg: 0 };
      const results = (opts.ext ? VARIANTS.concat(EXT) : VARIANTS).map(v => ({ ...v, trades: [] }));
      // Each day: download that day's 1 minute bars for its gappers (04:00 to 16:00 New York; premarket warms up
      // the 9 EMA), replay every test on them straight away, then let the bars go, so memory stays small.
      // Three days download at a time.
      let done = 0, stocks = 0, next = 0;
      async function worker() {
        while (next < tradeDays.length) {
          const day = tradeDays[next++], list = picks[day];
          if (list.length) {
            const b = await bars(list.map(p => p.sym), '1Min', day + 'T08:00:00Z', opts.ext ? new Date(Date.parse(day + 'T00:00:00Z') + 25 * 3600e3 + 60e3).toISOString() : day + 'T21:01:00Z');
            const dayTrades = [], series = [];
            // gap rank among the day's $1-$20 gappers (known at the open)
            const gapRank = new Map(list.filter(p => { const o = p.prev * (1 + p.gap / 100); return o >= 1 && o <= 20; }).sort((a, b) => b.gap - a.gap).map((p, i) => [p.sym, i + 1]));
            for (const p of list) {
              const one = b[p.sym]; if (!one || one.length < 30) continue;
              stocks++;
              const own = one.filter(x => etDay(x.time * 1000) === day);
              let cum = 0; series.push({ sym: p.sym, prev: p.prev, avgVol: p.avgVol, ts: own.map(x => x.time), c: own.map(x => x.close), cv: own.map(x => (cum += x.volume)) });
              const pick = { ...p, day }, prep = { 1: prepare(one, 1), 5: prepare(one, 5) };
              for (const r of results) { const x = replay(one, pick, { ...base, candle: r.candle, trail: r.trail, stop: r.stop, startET: WINDOWS[r.hours][0], endET: WINDOWS[r.hours][1], rr: r.rr, ...(r.timeStopMins != null ? { timeStopMins: r.timeStopMins } : {}) }, prep[r.candle]); r.trades.push(...x); dayTrades.push(...x); }
              await new Promise(r => setImmediate(r));
            }
            // live rank: at the moment of the buy, where the stock stood among the day's gappers priced $1-$20 by % up
            const last = (S, sec) => { let lo = 0, hi = S.ts.length - 1, k = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (S.ts[m] <= sec) { k = m; lo = m + 1; } else hi = m - 1; } return k < 0 ? null : S.c[k]; };
            const rankCache = new Map();
            for (const tr of dayTrades) {
              tr.gapRank = gapRank.get(tr.sym) || 99;
              if (!rankCache.has(tr.t)) {
                const sec = tr.t / 1000, up = [];
                for (const S of series) { const px = last(S, sec); if (px != null && px >= 1 && px <= 20) up.push([S.sym, px / S.prev - 1]); }
                up.sort((a, b) => b[1] - a[1]); rankCache.set(tr.t, new Map(up.map(([sym], i) => [sym, i + 1])));
              }
              tr.liveRank = rankCache.get(tr.t).get(tr.sym) || 99;
              // relative volume at the buy, worked out the way the scanner does: today's volume so far vs the usual by this time
              const S = series.find(z => z.sym === tr.sym), k = S ? S.ts.findIndex(x => x * 1000 > tr.t) : -1, cv = S ? S.cv[(k < 0 ? S.cv.length : k) - 1] : null;
              tr.rv = S && S.avgVol && cv ? cv / (S.avgVol * expectedFrac(tr.t)) : null;
            }
          }
          done++;
          if (!mine()) return;
          job.progress = `Testing day by day: ${done} of ${tradeDays.length} done`; job.tick = Date.now();
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      for (const r of results) Object.assign(r, stats(r.trades));
      const data = { length: stocks };
      if (!mine()) return;
      const main = results.filter(r => !r.test && !r.exit && !r.ext);
      const best = main.filter(r => r.n >= 10).sort((a, b) => b.totalR - a.totalR)[0] || main[0];
      const t = best.trades;
      job.result = {
        days: tradeDays.length, from: tradeDays[0], to: tradeDays[tradeDays.length - 1], stocks: data.length, window: [base.startET, base.endET],
        variants: main.map(({ trades, ...r }) => r),
        stopTests: results.filter(r => !r.exit && !r.ext && (r.test || (r.candle === 5 && r.trail === 'off'))).map(({ trades, ...r }) => r),
        best: { candle: best.candle, trail: best.trail },
        // top 5 gainers only, $1-$20, on the current settings (5 minute candles, fixed target, stop under the low of day)
        // exit tests: today's exits vs the new ones, for all stocks and the top gainers ($1-$20)
        exitTests: [['now', results.find(r => r.test && r.stop === 'lod' && r.hours === 'early')], ...results.filter(r => r.exit).map(r => [r.exit, r])].flatMap(([exit, r]) => {
          const src = r.trades.filter(x => x.price >= 1 && x.price <= 20);
          return [['all', () => true], ['live10', x => x.liveRank <= 10], ['live5', x => x.liveRank <= 5]]
            .map(([pick, f]) => { const t = src.filter(f); return { exit, pick, ...stats(t), avgMins: t.length ? t.reduce((a, x) => a + (x.mins || 0), 0) / t.length : null, best: t.length ? Math.max(...t.map(x => x.r)) : null }; });
        }),
        topTests: ['early', 'all'].flatMap(hours => {
          const src = results.find(r => r.test && r.stop === 'lod' && r.hours === hours).trades.filter(x => x.price >= 1 && x.price <= 20);
          return [['all', () => true], ['gap5', x => x.gapRank <= 5], ['rv5', x => x.rv >= 5], ['live10rv5', x => x.liveRank <= 10 && x.rv >= 5], ['live5rv5', x => x.liveRank <= 5 && x.rv >= 5], ['live10', x => x.liveRank <= 10], ['gap10', x => x.gapRank <= 10], ['live5', x => x.liveRank <= 5], ['live3', x => x.liveRank <= 3], ['live1', x => x.liveRank === 1]]
            .map(([pick, f]) => ({ hours, pick, ...stats(src.filter(f)) }));
        }),
        // pre-market to after hours vs 10:00-10:45 only, current settings; split by the session each trade was bought in
        extTests: opts.ext ? results.filter(r => r.ext).flatMap(r => {
          const src = r.trades.filter(x => x.price >= 1 && x.price <= 20);
          const ses = [['all', () => true], ['pre', x => x.tmin < 570], ['regular', x => x.tmin >= 570 && x.tmin < 960], ['post', x => x.tmin >= 960]];
          return [['all', () => true], ['live10', x => x.liveRank <= 10]].flatMap(([pick, f]) => ses.map(([session, g]) => {
            const t = src.filter(x => f(x) && g(x));
            return { window: r.ext, pick, session, ...stats(t), avgMins: t.length ? t.reduce((a, x) => a + (x.mins || 0), 0) / t.length : null };
          }));
        }) : null,
        extByHour: opts.ext ? (() => { const t = results.find(r => r.ext === 'ext').trades.filter(x => x.price >= 1 && x.price <= 20 && x.liveRank <= 10);
          return bucket(t, 'tmin', [240, 360, 480, 570, 600, 645, 720, 840, 960, 1080, 1200], (lo, hi) => `${String(Math.floor(lo / 60)).padStart(2, '0')}:${String(lo % 60).padStart(2, '0')}–${String(Math.floor(hi / 60)).padStart(2, '0')}:${String(hi % 60).padStart(2, '0')} NY`); })() : null,
        // every top 10 trade in the 10:00-10:45 window on the current settings (for money-per-trade sums)
        earlyExits: opts.ext ? results.filter(r => r.ext === 'early' || String(r.ext).startsWith('x-')).map(r => {
          const t = r.trades.filter(x => x.price >= 1 && x.price <= 20 && x.liveRank <= 10), how = {};
          t.forEach(x => { how[x.how] = (how[x.how] || 0) + 1; });
          const t5 = t.filter(x => x.liveRank <= 5);
          return { exit: r.ext === 'early' ? 'now (3:1)' : r.ext.slice(2), ...stats(t), dollars1000: t.reduce((a, x) => a + 1000 * x.r * x.pct, 0), how,
            top5: { ...stats(t5), dollars1000: t5.reduce((a, x) => a + 1000 * x.r * x.pct, 0) },
            avgMfeR: t.length ? t.reduce((a, x) => a + x.mfeR, 0) / t.length : null };
        }) : null,
        earlyTrades: opts.ext ? results.find(r => r.ext === 'early').trades.filter(x => x.price >= 1 && x.price <= 20 && x.liveRank <= 10).map(x => ({ day: x.day, sym: x.sym, tmin: x.tmin, entry: x.entry, stop: x.stop, target: x.target, r: x.r, how: x.how, mins: x.mins, mfeR: x.mfeR, price: x.price, chg: x.chg, gap: x.gap, rv: x.rv, liveRank: x.liveRank, gapRank: x.gapRank, emaRise: x.emaRise, vwapGap: x.vwapGap })) : null,
        extTrades: opts.ext ? results.find(r => r.ext === 'ext').trades.filter(x => x.price >= 1 && x.price <= 20 && x.liveRank <= 10).sort((a, b) => b.t - a.t).slice(0, 150) : null,
        byPrice: bucket(t, 'price', [1, 3, 5, 10, 20, 50.01], (lo, hi) => `$${lo}–$${Math.floor(hi)}`),
        byChg: bucket(t, 'chg', [-100, 0, 5, 10, 20, 50, 1000], (lo, hi) => lo === -100 ? 'Down on the day' : hi === 1000 ? `Up ${lo}%+` : `Up ${lo}–${hi}%`),
        byGap: bucket(t, 'gap', [4, 10, 20, 50, 10000], (lo, hi) => hi === 10000 ? `Gapped ${lo}%+` : `Gapped ${lo}–${hi}%`),
        byTime: bucket(t, 'tmin', [570, 600, 645, 720, 810, 960], (lo, hi) => `${String(Math.floor(lo / 60)).padStart(2, '0')}:${String(lo % 60).padStart(2, '0')}–${String(Math.floor(hi / 60)).padStart(2, '0')}:${String(hi % 60).padStart(2, '0')} NY`),
        trades: t.slice().sort((a, b) => b.t - a.t).slice(0, 200),
      };
      job.progress = 'Done';
      log(`Backtest finished: ${tradeDays.length} days, ${data.length} stock-days, best ${best.candle}m/${best.trail} ${best.n} trades ${best.totalR.toFixed(1)}R`);
    } catch (e) { if (mine()) { job.error = e.message; job.progress = ''; } log('Backtest failed: ' + e.message); }
    finally { if (mine()) job.running = false; }
  }

  async function handle(req, res, p, readBody, json) {
    if (p !== '/api/bot/backtest') return false;
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    if (req.method === 'POST') {
      const s = getSettings();
      if (!(s.alpacaKey && s.alpacaSecret)) { json(res, 400, { error: 'Add your Alpaca keys in Settings first.' }); return true; }
      // a run that hasn't moved on for 10 minutes is taken as stuck (a year-long run is fine as long as days keep finishing)
      if (job.running && Date.now() - (job.tick || job.at) < 10 * 60e3) { json(res, 409, { error: 'A backtest is already running.' }); return true; }
      let b = {}; try { b = JSON.parse(await readBody(req) || '{}'); } catch {}
      run(b);
    }
    json(res, 200, { running: job.running, progress: job.progress, error: job.error, result: job.result, at: job.at });
    return true;
  }
  return { handle };
}

module.exports = { startBacktest };
