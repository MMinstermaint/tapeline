// Tapeline backtest: index Opening Range Breakout (Joshua's SPX rules, 2026-12-05). A separate strategy test:
// it never trades and doesn't touch the bot.
//
// Rules: the high and low of the first 15 minutes (09:30-09:45 New York). After that, the first break wins:
// above the high = buy, below the low = sell short. Stop 3 SPX points, target 9 points (3:1). One trade a day;
// if neither is hit, it's closed at 16:00.
// Alpaca has no SPX index data, so it runs on SPY 1 minute bars and converts: 1 SPY dollar = 10 SPX points
// (SPY is a tenth of SPX, give or take dividends). Entries fill at the range level (or the bar's open if it gapped
// past it), plus 1 cent. If one minute touches both the stop and the target it counts the stop (cautious), and
// also reports how many trades that rule decided.
const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';
const PTS = 10; // SPX points per SPY dollar

const offCache = new Map();
function etOff(ms) {
  const h = Math.floor(ms / 3600e3); let off = offCache.get(h);
  if (off == null) { const d = new Date(h * 3600e3); off = Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC'); offCache.set(h, off); }
  return off;
}
const etDay = ms => new Date(ms + etOff(ms)).toISOString().slice(0, 10);
const etMin = ms => Math.floor(((ms + etOff(ms)) % 864e5) / 60e3);

// The tests: Joshua's rules first, then one change each
const VARIANTS = [
  { id: 'main', name: '15 min range, 3 pt stop, 9 pt target (your rules)', main: true },
  { id: 'long', name: 'Same, long breakouts only', side: 'long' },
  { id: 'short', name: 'Same, short breakouts only', side: 'short' },
  { id: 'trend', name: 'Same, only in the direction of the 200 day trend', trend: true },
  { id: 's5t15', name: '15 min range, 5 pt stop, 15 pt target', stop: 5, target: 15 },
  { id: 's3t6', name: '15 min range, 3 pt stop, 6 pt target (2:1)', target: 6 },
  { id: 'r5', name: '5 min range, 3 pt stop, 9 pt target', range: 5 },
  { id: 'r30', name: '30 min range, 3 pt stop, 9 pt target', range: 30 },
  { id: 'r60', name: '60 min range, 3 pt stop, 9 pt target', range: 60 },
  { id: 'opp', name: 'Opposite stop: stop at the other side of the range, 3:1 target', stop: 'range' },
  { id: 'eod', name: 'Range stop, no target: hold to the close (the paper version)', stop: 'range', target: 0 },
  // breakeven tests (asked 2026-12-05): once the trade is 3 points up, the stop moves to the entry
  { id: 'be', name: 'Your rules + stop to breakeven at +3 pts', be: 3 },
  { id: 'beS5', name: '5 pt stop, 15 pt target + breakeven at +3 pts', stop: 5, target: 15, be: 3 },
  { id: 'beOpp', name: 'Range stop, 3:1 target + breakeven at +3 pts', stop: 'range', be: 3 },
  // the minute the breakout happens: a 1 minute bar can't show whether its low came before or after the break,
  // so the cautious rule above counts many of those as stopped. These only count the entry minute's stop if
  // that minute closed past the stop (and its target is ignored).
  { id: 'fair', name: 'Your rules, entry minute judged on its close', fair: true },
  { id: 'fairBe', name: 'Your rules + breakeven at +3, entry minute judged on its close', fair: true, be: 3 },
  // entry on a candle close beyond the level, instead of the moment it trades there
  { id: 'c1', name: 'Your rules, but buy on a 1 min close beyond the level', confirm: 1 },
  { id: 'c5', name: 'Your rules, but buy on a 5 min close beyond the level', confirm: 5 },
  { id: 'c1be', name: '1 min close entry + breakeven at +3 pts', confirm: 1, be: 3 },
  { id: 'beOpp9', name: 'Range stop, 9 pt target + breakeven at +3 pts', stop: 'range', fixedTarget: 9, be: 3 },
].map(v => ({ range: 15, stop: 3, target: 9, side: 'both', trend: false, ...v }));

function startIndexOrb({ getSettings, log }) {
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
  async function bars(sym, tf, start, end) {
    const out = []; let token = '';
    do {
      const j = await get(`${DATA}/v2/stocks/bars?symbols=${sym}&timeframe=${tf}&start=${start}&end=${end}&limit=10000&adjustment=all&feed=${feed()}&sort=asc${token ? '&page_token=' + token : ''}`);
      for (const b of (j.bars || {})[sym] || []) out.push({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c });
      token = j.next_page_token;
      job.tick = Date.now();
    } while (token);
    return out;
  }

  // one day, one variant. m = that day's regular-session 1 minute bars (09:30-16:00)
  function day(m, v, trendUp) {
    const rng = m.filter(b => b.min < 570 + v.range), after = m.filter(b => b.min >= 570 + v.range);
    if (rng.length < v.range * 0.6 || !after.length) return null;
    const hi = Math.max(...rng.map(b => b.high)), lo = Math.min(...rng.map(b => b.low));
    const stopD = v.stop === 'range' ? (hi - lo) : v.stop / PTS, tgtD = v.target === 0 ? 0 : v.fixedTarget ? v.fixedTarget / PTS : v.stop === 'range' ? 3 * stopD : v.target / PTS;
    for (let i = 0; i < after.length; i++) {
      const b = after[i];
      let upBreak = b.high > hi, dnBreak = b.low < lo;
      if (v.confirm) {
        // wait for a candle (1 or 5 minutes) to close beyond the level; buy at that close
        const endsCandle = v.confirm === 1 || (b.min + 1) % v.confirm === 0;
        if (!endsCandle) continue;
        upBreak = b.close > hi; dnBreak = b.close < lo;
      }
      if (!upBreak && !dnBreak) continue;
      // the first break is the trade; if one minute broke both sides, the side nearer its open is taken as first
      let dir = upBreak && dnBreak ? (b.open - lo < hi - b.open ? -1 : 1) : upBreak ? 1 : -1;
      if ((v.side === 'long' && dir < 0) || (v.side === 'short' && dir > 0)) return null; // one trade a day: the first break only
      if (v.trend && trendUp != null && (dir > 0) !== trendUp) return null;
      const entry = v.confirm ? b.close + dir * 0.01 : dir > 0 ? Math.max(hi, b.open) + 0.01 : Math.min(lo, b.open) - 0.01;
      let stop = entry - dir * stopD; const target = tgtD ? entry + dir * tgtD : null;
      let exit = null, how = '', close = false;
      for (let j = v.confirm ? i + 1 : i; j < after.length; j++) {
        const x = after[j];
        if (v.fair && j === i) { if (dir > 0 ? x.close <= stop : x.close >= stop) { exit = x.close; how = 'stop'; break; } continue; }
        const hitStop = dir > 0 ? x.low <= stop : x.high >= stop, hitTgt = target != null && (dir > 0 ? x.high >= target : x.low <= target);
        // on the entry minute, only count the stop/target if the bar went that far past the entry
        if (hitStop) { exit = dir > 0 ? Math.min(stop, j === i ? stop : x.open) : Math.max(stop, j === i ? stop : x.open); how = (dir > 0 ? stop >= entry : stop <= entry) ? 'breakeven' : 'stop'; close = hitTgt; break; }
        if (hitTgt) { exit = target; how = 'target'; break; }
        // breakeven: once the trade has been far enough in profit, the stop moves to the entry (from the next minute)
        if (v.be && (dir > 0 ? x.high >= entry + v.be / PTS : x.low <= entry - v.be / PTS) && (dir > 0 ? stop < entry : stop > entry)) stop = entry;
      }
      if (exit == null) { exit = after[after.length - 1].close; how = 'held to close'; }
      const pts = dir * (exit - entry) * PTS;
      return { day: m[0].day, t: b.time * 1000, side: dir > 0 ? 'long' : 'short', hi: hi * PTS, lo: lo * PTS, rangePts: (hi - lo) * PTS, entry: entry * PTS, exit: exit * PTS, pts, r: pts / (stopD * PTS), how, close, tmin: b.min };
    }
    return null;
  }

  function stats(list) {
    const n = list.length, w = list.filter(t => t.pts > 0), l = list.filter(t => t.pts <= 0);
    const gw = w.reduce((a, t) => a + t.pts, 0), gl = -l.reduce((a, t) => a + t.pts, 0);
    let eq = 0, peak = 0, dd = 0; for (const t of list) { eq += t.pts; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
    return { n, win: n ? w.length / n : null, pts: gw - gl, avgPts: n ? (gw - gl) / n : null, avgR: n ? list.reduce((a, t) => a + t.r, 0) / n : null, pf: gl > 0 ? gw / gl : (gw > 0 ? 99 : null), maxDD: dd,
      targets: list.filter(t => t.how === 'target').length, stops: list.filter(t => t.how === 'stop').length, be: list.filter(t => t.how === 'breakeven').length, held: list.filter(t => t.how === 'held to close').length, close: list.filter(t => t.close).length };
  }

  async function run(opts) {
    const days = Math.min(1250, Math.max(20, +opts.days || 250));
    const gen = ++job.gen, mine = () => gen === job.gen;
    Object.assign(job, { running: true, error: '', result: null, at: Date.now(), tick: Date.now() });
    try {
      job.progress = 'Finding the trading days…';
      const cal = await get(`${PAPER}/v2/calendar?start=${new Date(Date.now() - (days * 1.5 + 20) * 864e5).toISOString().slice(0, 10)}&end=${etDay(Date.now() - 864e5)}`);
      const tradeDays = cal.map(d => d.date).filter(d => d < etDay(Date.now())).slice(-days);
      const start = tradeDays[0], end = tradeDays[tradeDays.length - 1] + 'T23:59:59Z';
      // 200 day trend: yesterday's close above its 200 day average
      job.progress = 'Daily SPY prices…';
      const daily = await bars('SPY', '1Day', new Date(Date.parse(start) - 320 * 864e5).toISOString().slice(0, 10), end), trendUp = {};
      for (let k = 200; k < daily.length; k++) { const s = daily.slice(k - 200, k).reduce((a, b) => a + b.close, 0) / 200; trendUp[etDay(daily[k].time * 1000 + 12 * 3600e3)] = daily[k - 1].close > s; }
      job.progress = 'Downloading SPY 1 minute bars…';
      const byDay = new Map();
      // a month at a time, so progress shows and memory stays small
      for (let i = 0; i < tradeDays.length; i += 21) {
        if (!mine()) return;
        const a = tradeDays[i], b = tradeDays[Math.min(i + 20, tradeDays.length - 1)];
        const list = await bars('SPY', '1Min', a + 'T13:00:00Z', b + 'T21:01:00Z');
        for (const x of list) { const ms = x.time * 1000, min = etMin(ms); if (min < 570 || min >= 960) continue; const d = etDay(ms); x.min = min; x.day = d; (byDay.get(d) || byDay.set(d, []).get(d)).push(x); }
        job.progress = `Downloading SPY 1 minute bars: ${Math.min(tradeDays.length, i + 21)} of ${tradeDays.length} days`;
      }
      const results = VARIANTS.map(v => ({ ...v, trades: [] }));
      for (const d of tradeDays) { const m = byDay.get(d); if (!m) continue; for (const r of results) { const t = day(m, r, trendUp[d]); if (t) r.trades.push(t); } }
      for (const r of results) Object.assign(r, stats(r.trades));
      const main = results.find(r => r.main).trades;
      job.result = {
        days: tradeDays.length, from: tradeDays[0], to: tradeDays[tradeDays.length - 1],
        variants: results.map(({ trades, ...r }) => r),
        byMonth: [...new Set(main.map(x => x.day.slice(0, 7)))].sort().map(mo => ({ label: mo, ...stats(main.filter(x => x.day.startsWith(mo))) })),
        byYear: [...new Set(main.map(x => x.day.slice(0, 4)))].sort().map(y => ({ label: y, ...stats(main.filter(x => x.day.startsWith(y))) })),
        bySide: ['long', 'short'].map(s => ({ label: s, ...stats(main.filter(x => x.side === s)) })),
        byRange: [[0, 15], [15, 25], [25, 40], [40, 1e9]].map(([a, b]) => ({ label: b > 1e8 ? `Range ${a}+ pts` : `Range ${a}-${b} pts`, ...stats(main.filter(x => x.rangePts >= a && x.rangePts < b)) })),
        trades: main.slice().reverse(),
      };
      job.progress = 'Done';
      log(`Index ORB backtest finished: ${tradeDays.length} days, main ${job.result.variants[0].n} trades ${job.result.variants[0].pts.toFixed(1)} pts`);
    } catch (e) { if (mine()) { job.error = e.message; job.progress = ''; } log('Index ORB backtest failed: ' + e.message); }
    finally { if (mine()) job.running = false; }
  }

  async function handle(req, res, p, readBody, json) {
    if (p !== '/api/strategies/indexorb/backtest') return false;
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
  return { handle, _test: { day, stats } };
}

module.exports = { startIndexOrb, VARIANTS };
