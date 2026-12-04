// Tapeline scanner engine: turns trades, halts and news into
// per-symbol state, 10 second candles and momentum alerts.
const EventEmitter = require('events');

const BAR_SEC = 10;          // base candle size
const MAX_BARS = 2400;       // about 6.5 hours of 10s bars
const C5_SEC = 300;          // window for the "5m change"

// Eastern time helpers (cached per second, Intl is slow)
const etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', weekday: 'short', hour12: false });
let etCache = { s: -1, v: null };
function etParts(ms) {
  const s = Math.floor(ms / 1000);
  if (etCache.s === s) return etCache.v;
  const p = Object.fromEntries(etFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const v = { min: (+p.hour % 24) * 60 + +p.minute, weekend: p.weekday === 'Sat' || p.weekday === 'Sun' };
  etCache = { s, v };
  return v;
}
const isRegular = ms => { const { min, weekend } = etParts(ms); return !weekend && min >= 570 && min < 960; };

// Share of a normal day's volume expected to have traded by this time (ET).
// Premarket 04:00-09:30 ~8%, regular session front-loaded to ~95%, after hours the rest.
function expectedFrac(ms) {
  const { min, weekend } = etParts(ms);
  if (weekend || min < 240) return 1;
  if (min < 570) return Math.max(0.01, 0.08 * (min - 240) / 330);
  if (min < 960) { const x = (min - 570) / 390; return 0.08 + 0.87 * (1 - Math.pow(1 - x, 1.5)); }
  if (min < 1200) return 0.95 + 0.05 * (min - 960) / 240;
  return 1;
}

const BAD_NEWS = /offering|dilut|registered direct|at-the-market|\bATM\b|warrant|private placement|delist|bankrupt/i;
function classify(headline) {
  const h = headline || '';
  const rules = [
    [/FDA|clearance|approval/i, 'FDA'], [/phase|trial|data/i, 'Trial data'], [/earnings|revenue|results|quarter/i, 'Earnings'],
    [/contract|agreement|order|award/i, 'Contract'], [/partner|collaborat|acqui|merger/i, 'Partnership'],
    [/reverse split|reverse stock split/i, 'Reverse split'], [BAD_NEWS, 'Offering']];
  const hit = rules.find(([re]) => re.test(h));
  return { cat: hit ? hit[1] : 'News', bad: BAD_NEWS.test(h) };
}

// trade condition codes (CTA and UTP) whose price must not update last, high or low
const NO_PRICE = new Set(['B', 'C', 'G', 'H', 'I', 'M', 'N', 'P', 'Q', 'R', 'U', 'V', 'W', 'Z', '4', '7', '9']);
// official open and close reports repeat volume that was already counted
const NO_VOL = new Set(['M', 'Q', '9']);
const RUN_WINDOW = 300; // seconds a running-up move has to happen in
const MAX_ALERTS = 1500;

class Engine extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.S = new Map();
    this.now = Date.now();
    this.alerts = [];
    this.halts = [];
    this.opts = Object.assign({ hodMinChg: 5, runStep: 5, throttleMs: 30000 }, opts);
    // while the feed is still catching up on today's highs after a (re)start, alerts are listed but silent
    this.quietUntil = 0;
  }

  // Reference data: prev close, average daily volume, float, plus any day state from a snapshot
  setRef(sym, ref) {
    let s = this.S.get(sym);
    if (!s) {
      s = { sym, prev: null, open: null, price: null, hod: null, lod: null, vol: 0, avg: null, float: null,
            news: null, halted: false, bars: [], c5: 0, lastAlert: 0, runAt: null, runT: 0, ver: 0 };
      this.S.set(sym, s);
    }
    for (const k of Object.keys(ref)) if (ref[k] != null) s[k] = ref[k];
    return s;
  }

  trade(sym, price, size, ts, cond) {
    const s = this.S.get(sym);
    if (!s || !s.prev || !(price > 0)) return;
    // trades flagged as odd lots, average-price, late or out-of-sequence prints count towards volume
    // but must not move the price, high or low (the same rule the exchanges' own charts use)
    if (cond && cond.length) {
      if (cond.some(c => NO_VOL.has(c))) size = 0;
      if (cond.some(c => NO_PRICE.has(c))) {
        s.vol += size; s.ver = (s.ver || 0) + 1;
        const b = s.bars[s.bars.length - 1];
        if (b && b.time === Math.floor(ts / 1000 / BAR_SEC) * BAR_SEC) b.volume += size;
        return;
      }
    }
    if (ts > this.now) this.now = ts;
    const prevHod = s.hod;
    s.ver = (s.ver || 0) + 1;
    s.price = price;
    s.vol += size;
    if (s.lod == null || price < s.lod) s.lod = price;
    if (isRegular(ts)) { if (s.open == null) s.open = price; s.rclose = price; }

    // 10 second candle
    const t = Math.floor(ts / 1000 / BAR_SEC) * BAR_SEC;
    let b = s.bars[s.bars.length - 1];
    if (!b || b.time !== t) {
      if (b && t < b.time) return; // late print, ignore for candles
      b = { time: t, open: price, high: price, low: price, close: price, volume: 0 };
      s.bars.push(b);
      if (s.bars.length > MAX_BARS) s.bars.shift();
    }
    if (price > b.high) b.high = price;
    if (price < b.low) b.low = price;
    b.close = price;
    b.volume += size;

    // 5 minute change: price now vs the close of the candle ~5 minutes ago
    const cutoff = t - C5_SEC;
    let ref = null;
    for (let i = s.bars.length - 1; i >= 0; i--) { if (s.bars[i].time <= cutoff) { ref = s.bars[i].close; break; } }
    if (ref == null) ref = s.bars[0].open;
    s.c5 = (price / ref - 1) * 100;

    const chg = (price / s.prev - 1) * 100;
    if (prevHod == null || price > prevHod) {
      s.hod = price;
      if (prevHod != null && chg >= this.opts.hodMinChg) this.alert(s, 'hod');
    }
    // running up: the price is runStep % or more above its lowest point of the last 5 minutes,
    // and (for repeat alerts) another runStep % above the last running-up alert
    const step = this.opts.runStep;
    if (step > 0) {
      let low5 = price;
      for (let i = s.bars.length - 1; i >= 0 && s.bars[i].time > t - RUN_WINDOW; i--) if (s.bars[i].low < low5) low5 = s.bars[i].low;
      if (s.runAt && (price < s.runAt * (1 - step / 100) || this.now - s.runT > 30 * 60e3)) s.runAt = null;
      if (price >= low5 * (1 + step / 100) && (!s.runAt || price >= s.runAt * (1 + step / 100))) {
        const gain = (price / low5 - 1) * 100;
        s.runAt = price; s.runT = this.now;
        this.alert(s, 'run', true, { gain });
      }
    }
  }

  halt(sym, halted, code, ts) {
    const s = this.S.get(sym);
    if (!s || s.halted === halted) return;
    if (ts > this.now) this.now = ts;
    s.halted = halted;
    const h = { t: ts, sym, kind: halted ? 'Halted' : 'Resumed', code: code || '', price: s.price };
    this.halts.unshift(h);
    if (this.halts.length > 200) this.halts.pop();
    this.emit('halt', h);
    this.alert(s, halted ? 'halt' : 'res', true);
  }

  newsItem(symbols, headline, ts, source, url) {
    const c = classify(headline);
    if (url && !/^https?:\/\//i.test(url)) url = '';
    for (const sym of symbols) {
      const s = this.S.get(sym);
      if (!s) continue;
      const n = { cat: c.cat, bad: c.bad, text: headline, t: ts, source: source || '', url: url || '' };
      // today's headlines for the stock details panel, newest first, without repeats
      const list = s.newsList || (s.newsList = []);
      // the same story often arrives from Benzinga and from the press-release wire with small differences
      const norm = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const key = norm(headline);
      if (list.some(x => norm(x.text) === key)) continue;
      { list.push(n); list.sort((a, b) => b.t - a.t); if (list.length > 10) list.length = 10; }
      if (!s.news || ts >= s.news.t) s.news = n;
    }
  }


  alert(s, type, force, extra) {
    if (!force && this.now - s.lastAlert < this.opts.throttleMs) return;
    if (!force) s.lastAlert = this.now;
    const a = { id: this.now + '-' + s.sym + '-' + type, t: this.now, type, sym: s.sym, price: s.price,
      chg: s.prev ? (s.price / s.prev - 1) * 100 : 0, c5: s.c5, vol: s.vol, rv: this.rvol(s), float: s.float, news: s.news };
    if (extra) Object.assign(a, extra);
    if (Date.now() < this.quietUntil && type !== 'halt' && type !== 'res') a.quiet = true;
    this.alerts.unshift(a);
    if (this.alerts.length > MAX_ALERTS) this.alerts.pop();
    this.emit('alert', a);
  }

  // Rebuild the HOD and running-up alerts a stock would have given earlier today, from its 1 minute bars
  // (oldest first). Only bars that finished before `before` (ms) count, so nothing doubles up with live alerts.
  pastAlerts(sym, bars, before) {
    const s = this.S.get(sym);
    if (!s || !s.prev || !bars.length) return [];
    const out = [], step = this.opts.runStep, win = [];
    let hod = null, vol = 0, runAt = null, runT = 0, lastHod = 0;
    const mk = (t, type, price, extra) => {
      const c5ref = win.length > 5 ? win[win.length - 6].close : win[0].open;
      const a = { id: t + '-' + sym + '-' + type, t, type, sym, price, past: true,
        chg: (price / s.prev - 1) * 100, c5: (price / c5ref - 1) * 100, vol,
        rv: s.avg ? vol / (s.avg * expectedFrac(t)) : null, float: s.float,
        news: s.news && s.news.t <= t ? s.news : null };
      if (extra) Object.assign(a, extra);
      out.push(a);
    };
    for (const b of bars) {
      const t0 = b.time * 1000, t = t0 + 59e3; // the move happened some time in that minute
      if (t >= before) break;
      vol += b.volume; win.push(b); if (win.length > 6) win.shift();
      const chg = (b.high / s.prev - 1) * 100;
      if (hod == null) hod = b.high;
      else if (b.high > hod) {
        hod = b.high;
        if (chg >= this.opts.hodMinChg && t - lastHod >= this.opts.throttleMs) { lastHod = t; mk(t, 'hod', b.high); }
      }
      if (step > 0) {
        const low5 = Math.min(...win.slice(-5).map(x => x.low));
        if (runAt && (b.low < runAt * (1 - step / 100) || t - runT > 30 * 60e3)) runAt = null;
        if (b.high >= low5 * (1 + step / 100) && (!runAt || b.high >= runAt * (1 + step / 100))) {
          runAt = b.high; runT = t;
          mk(t, 'run', b.high, { gain: (b.high / low5 - 1) * 100 });
        }
      }
    }
    return out;
  }

  // Add rebuilt alerts to the list (newest first) without sounds or pop-ups
  addPast(list) {
    if (!list.length) return;
    const have = new Set(this.alerts.map(a => a.id));
    for (const a of list) if (!have.has(a.id)) this.alerts.push(a);
    this.alerts.sort((x, y) => y.t - x.t);
    if (this.alerts.length > MAX_ALERTS) this.alerts.length = MAX_ALERTS;
    this.emit('alerts');
  }

  rvol(s) { return s.avg ? s.vol / (s.avg * expectedFrac(this.now)) : null; }

  row(s) {
    return { sym: s.sym, prev: s.prev, open: s.open, price: s.price, hod: s.hod, lod: s.lod, vol: s.vol, avg: s.avg,
      float: s.float, rv: this.rvol(s), c5: s.c5, halted: s.halted, news: s.news, rclose: s.rclose };
  }

  // The rows sent to screens: biggest movers and highest relative volume
  top(n = 250) {
    const live = [...this.S.values()].filter(s => s.price && s.prev);
    const byChg = live.slice().sort((a, b) => b.price / b.prev - a.price / a.prev).slice(0, n);
    const byRv = live.filter(s => s.avg).sort((a, b) => b.vol / b.avg - a.vol / a.avg).slice(0, 60);
    // after hours: the biggest moves since the 4pm close
    const byAh = live.filter(s => s.rclose).sort((a, b) => b.price / b.rclose - a.price / a.rclose).slice(0, 60);
    const seen = new Set(), out = [];
    for (const s of byChg.concat(byRv, byAh)) if (!seen.has(s.sym)) { seen.add(s.sym); out.push(this.row(s)); }
    return out;
  }

  bars(sym) { const s = this.S.get(sym); return s ? s.bars : []; }

  clearAll() { this.S.clear(); this.alerts.length = 0; this.halts.length = 0; this.now = Date.now(); }

  // Call at 04:00 ET each day if the app runs overnight
  resetDay() {
    for (const s of this.S.values()) {
      // yesterday's 4pm close, not the last after-hours print
      if (s.rclose || s.price) s.prev = s.rclose || s.price;
      // headlines are kept (the flame colour shows their age); only drop ones older than 3 days
      const old = Date.now() - 3 * 864e5;
      if (s.newsList) s.newsList = s.newsList.filter(n => n.t >= old);
      if (s.news && s.news.t < old) s.news = null;
      Object.assign(s, { open: null, hod: null, lod: null, vol: 0, bars: [], c5: 0, rclose: null, halted: false });
    }
    this.alerts.length = 0; this.halts.length = 0;
  }
}

module.exports = { Engine, classify, etParts, isRegular, expectedFrac, NO_PRICE, NO_VOL };
