// ORB setup helper (Joshua, 2026-12-09): finds the opening range breakout setup from the "Dark Side of ORB" video
// on 5-minute candles and marks each step on the chart, so the entry candle is easy to spot:
//   1. Opening range = high and low of 09:30-09:45 New York (14:30-14:45 UK).
//   2. A 5-minute candle closes outside the range AND leaves a fair value gap (the candle before it and the candle
//      after it don't overlap). The gap is shaded.
//   3. Price comes back to the range level (the retest). We follow the lowest low (highest high for sells).
//   4. Entry: the first candle that closes in the trade's direction beyond the high (low for sells) of the candle that
//      made that lowest low, i.e. it engulfs the swing candle. Stop at the swing, target 2R.
//   The idea is cancelled if a candle closes back beyond the other side of the range. One trade a day; entries
//   after 11:00 New York (16:00 UK) are flagged as late because they tested worse.
// Uses only candles that have finished, so in Practice it never peeks ahead.
(function () {
  'use strict';
  const offC = new Map();
  function etOff(s) { // New York offset in seconds, cached by hour
    const h = Math.floor(s / 3600); let v = offC.get(h);
    if (v == null) { const d = new Date(h * 3600e3); v = (Date.parse(d.toLocaleString('en-US', { timeZone: 'America/New_York' }) + ' UTC') - Date.parse(d.toLocaleString('en-US', { timeZone: 'UTC' }) + ' UTC')) / 1000; offC.set(h, v); }
    return v;
  }
  const etMin = s => Math.floor(((s + etOff(s)) % 86400) / 60);
  const etDay = s => new Date((s + etOff(s)) * 1000).toISOString().slice(0, 10);
  const OPEN = 570, OR_END = 585, CUT = 660, CLOSE = 960;

  // b1: 1-minute bars {time (UTC seconds, minute start), open, high, low, close}. o: {now (seconds), bias (1 up, -1 down, 0/null unknown), rr}
  function scan(b1, o) {
    o = o || {}; const now = o.now == null ? Infinity : o.now, rr = o.rr || 2;
    const out = { stage: 'none', marks: [] };
    if (!b1 || !b1.length) return out;
    const day = etDay(b1[b1.length - 1].time);
    const m1 = b1.filter(b => { const m = etMin(b.time); return m >= OPEN && m < CLOSE && etDay(b.time) === day; });
    if (!m1.length) { out.stage = 'before'; return out; }
    // finished 5-minute candles of today's regular session
    const c5 = [];
    for (const b of m1) {
      const k = Math.floor((etMin(b.time) - OPEN) / 5), t = b.time - (etMin(b.time) - OPEN - k * 5) * 60;
      let c = c5[k];
      if (!c) c5[k] = c = { k, t, open: b.open, high: b.high, low: b.low, close: b.close };
      else { c.high = Math.max(c.high, b.high); c.low = Math.min(c.low, b.low); c.close = b.close; }
    }
    const done = []; for (let k = 0; k < c5.length; k++) { const c = c5[k]; if (c && c.t + 300 <= now) done[k] = c; }
    if (!done[0] || !done[1] || !done[2]) { out.stage = 'range'; return out; }
    const H = Math.max(done[0].high, done[1].high, done[2].high), L = Math.min(done[0].low, done[1].low, done[2].low);
    Object.assign(out, { H, L, day, rangeT: done[0].t });
    const last = done.length - 1;
    const tm = t => etMin(t);

    // every breakout candle that closes outside the range; the ones that also leave a gap are setups
    const setups = []; let firstNoGap = null;
    for (let k = 3; k < last; k++) {
      const a = done[k - 1], b = done[k], c = done[k + 1]; if (!a || !b || !c) continue;
      if (b.close > H) {
        if (c.low > a.high) setups.push({ side: 'BUY', k, t: b.t, gapTop: c.low, gapBot: a.high, gapT0: a.t, gapT1: c.t, overlap: a.high <= H && c.low >= H, lvl: H });
        else if (!firstNoGap) firstNoGap = { side: 'BUY', t: b.t };
      }
      if (b.close < L) {
        if (c.high < a.low) setups.push({ side: 'SELL', k, t: b.t, gapTop: a.low, gapBot: c.high, gapT0: a.t, gapT1: c.t, overlap: a.low >= L && c.high <= L, lvl: L });
        else if (!firstNoGap) firstNoGap = { side: 'SELL', t: b.t };
      }
    }
    // a close beyond the range on the very last finished candle may still become a setup when the next candle closes
    const lb = done[last], lp = done[last - 1];
    const pending = last >= 3 && lb && (lb.close > H || lb.close < L) ? { side: lb.close > H ? 'BUY' : 'SELL', t: lb.t } : null;

    // walk each setup forward: retest, swing, engulfing entry (or cancelled)
    for (const s of setups) {
      const buy = s.side === 'BUY'; s.stage = 'retest';
      for (let j = s.k + 2; j <= last; j++) {
        const x = done[j]; if (!x) continue;
        if (buy ? x.close < L : x.close > H) { s.stage = 'cancelled'; s.cancelT = x.t; break; }
        if (s.stage === 'retest') {
          if (buy ? x.low <= s.lvl : x.high >= s.lvl) { s.stage = 'engulf'; s.retestT = x.t; s.ext = buy ? x.low : x.high; s.extT = x.t; s.extC = { high: x.high, low: x.low }; s.trigger = buy ? x.high : x.low; }
          continue;
        }
        if (buy ? x.low < s.ext : x.high > s.ext) { s.ext = buy ? x.low : x.high; s.extT = x.t; s.extC = { high: x.high, low: x.low }; s.trigger = buy ? x.high : x.low; continue; }
        if (buy ? x.close > s.trigger && x.close > x.open : x.close < s.trigger && x.close < x.open) {
          const risk = Math.abs(x.close - s.ext);
          s.stage = 'entry'; s.entry = { t: x.t, px: x.close, stop: s.ext, risk, target: buy ? x.close + rr * risk : x.close - rr * risk, late: tm(x.t) >= CUT, c: { high: x.high, low: x.low } };
          break;
        }
      }
      s.withTrend = o.bias ? (buy ? o.bias > 0 : o.bias < 0) : null;
    }
    // one trade a day: the earliest entry wins; otherwise show the setup that got furthest (newest if tied)
    const rank = { entry: 3, engulf: 2, retest: 1, cancelled: 0 };
    let pick = setups.filter(s => s.stage === 'entry').sort((a, b) => a.entry.t - b.entry.t)[0];
    if (!pick) pick = setups.slice().sort((a, b) => rank[b.stage] - rank[a.stage] || b.t - a.t)[0];
    out.setups = setups; out.setup = pick || null; out.firstNoGap = firstNoGap; out.pending = !pick || pick.stage === 'cancelled' ? pending : null;
    out.late = tm(lb.t) + 5 >= CUT;
    out.stage = pick ? pick.stage : 'break';

    // markers, on 5-minute candle start times
    const M = out.marks;
    if (firstNoGap && (!pick || firstNoGap.t < pick.t)) M.push({ t: firstNoGap.t, kind: 'nogap', side: firstNoGap.side });
    if (pick) {
      M.push({ t: pick.t, kind: 'break', side: pick.side });
      if (pick.retestT) M.push({ t: pick.retestT, kind: 'retest', side: pick.side });
      if (pick.extT && pick.extT !== pick.retestT) M.push({ t: pick.extT, kind: 'swing', side: pick.side });
      if (pick.entry) M.push({ t: pick.entry.t, kind: 'entry', side: pick.side });
      if (pick.cancelT) M.push({ t: pick.cancelT, kind: 'cancel', side: pick.side });
    }
    return out;
  }

  /* ---------- drawing ---------- */
  // o: { chart, candles, box, toChart(t5start, kind) -> chart time of the candle to mark, lvl(price) -> text, onUse(stopPts, side) }
  function attach(o) {
    const L = window.LightweightCharts, { chart, candles, box } = o;
    if (!document.getElementById('orbcss')) {
      const st = document.createElement('style'); st.id = 'orbcss';
      st.textContent = `.orbgap{position:absolute;inset:0;z-index:2;pointer-events:none;overflow:hidden}.orbgap>div{position:absolute;border:1px dashed}.orbgap>.c{border-width:2px;border-radius:4px}
.orbpan{position:absolute;left:10px;top:28px;z-index:4;max-width:370px;background:color-mix(in srgb,var(--panel) 92%,transparent);border:1px solid var(--line);border-radius:8px;padding:6px 10px 8px;font-size:12.5px;line-height:1.4;box-shadow:0 2px 10px rgba(0,0,0,.18)}
.orbpan .hd{display:flex;align-items:center;gap:6px;margin-bottom:2px}.orbpan .hd small{color:var(--mute)}
.orbpan .mini{margin-left:auto;min-height:0;padding:0 6px;border:0;background:none;font-size:13px}
.orbpan .r{display:grid;grid-template-columns:16px 1fr;gap:4px;margin-top:3px}.orbpan .r>b{text-align:center}
.orbpan .r.ok>b{color:var(--up)}.orbpan .r.now>b{color:#2fb8ff}.orbpan .r.bad{color:var(--mute)}.orbpan .r.bad>b{color:var(--down)}.orbpan .r.now span{font-weight:600}
.orbpan .use{min-height:0;padding:4px 10px;margin-top:3px;font-size:12.5px;border-color:#2fb8ff}`;
      document.head.appendChild(st);
    }
    const mk = L.createSeriesMarkers ? L.createSeriesMarkers(candles, []) : null;
    const gapEl = document.createElement('div'); gapEl.className = 'orbgap'; gapEl.hidden = true; box.appendChild(gapEl);
    const pan = document.createElement('div'); pan.className = 'orbpan'; pan.hidden = true; box.appendChild(pan);
    const lines = {}; let R = null, on = false, small = false, lastSig = null;
    const fmt = o.lvl || (v => v.toFixed(1));
    const uk = t => new Date(t * 1000).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
    const GREEN = '#35c47a', RED = '#ef5b61', BLUE = '#2fb8ff', GOLD = '#e2b33c', GREY = '#8a8f98';

    function line(k, price, color, title, style) {
      if (lines[k]) { candles.removePriceLine(lines[k]); delete lines[k]; }
      if (price != null && on) lines[k] = candles.createPriceLine({ price, color, lineWidth: k === 'trigger' ? 2 : 1, lineStyle: style ?? 2, axisLabelVisible: true, title });
    }
    // shaded gap, plus outlines around the swing candle and the candle that engulfed it
    function box5(t, hi, lo, endT) { // screen box covering a 5-minute candle (several bars on the 1-minute chart)
      const ts = chart.timeScale(), sp = ts.options().barSpacing || 6, xa = ts.timeToCoordinate(o.toChart(t, 'gap0')), xb = ts.timeToCoordinate(o.toChart(endT ?? t, 'end'));
      const y1 = candles.priceToCoordinate(hi), y2 = candles.priceToCoordinate(lo);
      if (xa == null || xb == null || y1 == null || y2 == null) return null;
      return { left: xa - sp / 2 - 2, width: xb - xa + sp + 4, top: Math.min(y1, y2) - 3, height: Math.abs(y2 - y1) + 6 };
    }
    function gap() {
      const s = R && R.setup; gapEl.innerHTML = ''; gapEl.hidden = true;
      if (!on || !s) return;
      const ts = chart.timeScale(), x0 = ts.timeToCoordinate(o.toChart(s.gapT0, 'gap0')), y1 = candles.priceToCoordinate(s.gapTop), y2 = candles.priceToCoordinate(s.gapBot);
      const add = (st, cls, title) => { const d = document.createElement('div'); d.className = cls; d.title = title; Object.assign(d.style, Object.fromEntries(Object.entries(st).map(([k, v]) => [k, typeof v === 'number' ? v + 'px' : v]))); gapEl.appendChild(d); };
      if (x0 != null && y1 != null && y2 != null) {
        const endT = s.entry ? s.entry.t : s.cancelT, xe = endT != null ? ts.timeToCoordinate(o.toChart(endT, 'gap1')) : null;
        const x1 = xe != null ? xe : box.clientWidth - 62;
        add({ left: x0, width: Math.max(4, x1 - x0), top: Math.min(y1, y2), height: Math.max(2, Math.abs(y2 - y1)), borderColor: s.side === 'BUY' ? GREEN : RED, background: s.side === 'BUY' ? 'rgba(53,196,122,.16)' : 'rgba(239,91,97,.16)' }, 'g', 'Fair value gap');
      }
      if (s.extC) { const b = box5(s.extT, s.extC.high, s.extC.low); if (b) add({ ...b, borderColor: BLUE }, 'c', s.side === 'BUY' ? 'Swing low candle: a close above its high is the entry' : 'Swing high candle: a close below its low is the entry'); }
      if (s.entry) { const b = box5(s.entry.t, s.entry.c.high, s.entry.c.low); if (b) add({ ...b, borderColor: s.side === 'BUY' ? GREEN : RED, borderWidth: '2px', borderStyle: 'solid' }, 'c', 'Engulfing candle: the entry'); }
      gapEl.hidden = false;
    }
    function markers() {
      if (!mk) return; if (!on || !R) { mk.setMarkers([]); return; }
      const seen = new Map();
      for (const m of R.marks) {
        const buy = m.side === 'BUY', time = o.toChart(m.t, m.kind);
        let x;
        if (m.kind === 'entry') x = { position: buy ? 'belowBar' : 'aboveBar', shape: buy ? 'arrowUp' : 'arrowDown', color: buy ? GREEN : RED, text: buy ? 'BUY: engulfing' : 'SELL: engulfing', size: 2 };
        else if (m.kind === 'break') x = { position: buy ? 'aboveBar' : 'belowBar', shape: 'square', color: GOLD, text: 'break + gap', size: 1 };
        else if (m.kind === 'retest') x = { position: buy ? 'belowBar' : 'aboveBar', shape: 'circle', color: BLUE, text: 'retest', size: 1 };
        else if (m.kind === 'swing') x = { position: buy ? 'belowBar' : 'aboveBar', shape: 'circle', color: BLUE, text: buy ? 'swing low' : 'swing high', size: 1 };
        else if (m.kind === 'cancel') x = { position: buy ? 'belowBar' : 'aboveBar', shape: 'square', color: GREY, text: 'cancelled', size: 1 };
        else if (m.kind === 'nogap') x = { position: buy ? 'aboveBar' : 'belowBar', shape: 'square', color: GREY, text: 'break, no gap', size: 0.6 };
        // two markers on one candle (on 15-minute candles): keep both, the library stacks them
        seen.set(time + m.kind, { time, ...x });
      }
      mk.setMarkers([...seen.values()].sort((a, b) => a.time - b.time));
    }
    function panel() {
      if (!on || !R || R.stage === 'none') { pan.hidden = true; return; }
      const s = R.setup, buy = s ? s.side === 'BUY' : null, row = (st, t) => `<div class="r ${st}"><b>${st === 'ok' ? '✓' : st === 'now' ? '→' : st === 'bad' ? '✕' : '○'}</b><span>${t}</span></div>`;
      let h = `<div class="hd"><b>ORB setup</b> <small>video rules · 5-min candles</small><button class="mini" title="Show less / more">${small ? '▸' : '▾'}</button></div>`;
      const rows = [];
      if (R.stage === 'before') rows.push(row('now', 'Waiting for the US open (14:30 UK).'));
      else if (R.stage === 'range') rows.push(row('now', 'Opening range builds 14:30 to 14:45 UK.'));
      else {
        rows.push(row('ok', `Opening range ${fmt(R.L)} to ${fmt(R.H)}`));
        if (!s) {
          rows.push(row('now', R.pending ? `The ${uk(R.pending.t)} candle closed ${R.pending.side === 'BUY' ? 'above' : 'below'} the range. It's a gap if the next candle doesn't overlap the one before the breakout.` : 'Wait for a 5-min candle to close outside the range and leave a gap.'));
          if (R.firstNoGap) rows.push(row('bad', `The ${uk(R.firstNoGap.t)} candle broke out with no gap: the video skips that.`));
          rows.push(row('', 'Then wait for the retest, then the engulfing candle.'));
        } else {
          rows.push(row(s.stage === 'cancelled' && !s.retestT ? 'bad' : 'ok', `The ${uk(s.t)} candle broke ${buy ? 'up' : 'down'} and left a gap (shaded)${s.overlap ? '. The gap sits on the range level: stronger' : ''}.`));
          if (s.stage === 'retest') rows.push(row('now', `Wait for price to come back to ${fmt(s.lvl)} (the range ${buy ? 'high' : 'low'}).`));
          else if (s.retestT) rows.push(row('ok', `Retest on the ${uk(s.retestT)} candle. ${buy ? 'Lowest low' : 'Highest high'} since: ${fmt(s.ext)}.`));
          if (s.stage === 'engulf') rows.push(row('now', `<b>${buy ? 'BUY' : 'SELL'}</b> when a ${buy ? 'green' : 'red'} candle closes ${buy ? 'above' : 'below'} <b>${fmt(s.trigger)}</b> (the blue line).`));
          else if (s.stage === 'retest') rows.push(row('', `Then ${buy ? 'BUY' : 'SELL'} when a ${buy ? 'green' : 'red'} candle closes ${buy ? 'above the high' : 'below the low'} of the ${buy ? 'lowest' : 'highest'} candle.`));
          if (s.stage === 'cancelled') rows.push(row('bad', `Cancelled: the ${uk(s.cancelT)} candle closed back ${buy ? 'below the range low' : 'above the range high'}.`));
          if (s.entry) {
            const e = s.entry;
            rows.push(row('ok', `<b>${buy ? 'BUY' : 'SELL'} signal ${fmt(e.px)}</b>: the ${uk(e.t)} candle engulfed the swing (closed ${uk(e.t + 300)}). Stop ${fmt(e.stop)} (${e.risk.toFixed(1)} pts), 2R target ${fmt(e.target)}.${e.late ? ' <i>After 16:00 UK: tested weaker.</i>' : ''}`));
            if (o.onUse) rows.push(`<div class="r"><b></b><span><button class="use">Put this stop and 2R in my ticket</button></span></div>`);
          }
          if (s.withTrend === false) rows.push(row('bad', `Against the 20-day trend: the stricter version skips this.`));
          else if (s.withTrend === true) rows.push(row('ok', `With the 20-day trend.`));
        }
        if (!s || (s.stage !== 'entry')) if (R.late) rows.push(row('bad', 'It is after 16:00 UK: late setups tested weaker.'));
      }
      pan.innerHTML = h + (small ? '' : rows.join(''));
      pan.hidden = false;
      pan.querySelector('.mini').onclick = e => { e.stopPropagation(); small = !small; panel(); };
      const u = pan.querySelector('.use'); if (u) u.onclick = e => { e.stopPropagation(); o.onUse(s.entry.risk, s.side, s.entry); };
    }
    function drawAll() {
      const s = R && R.setup;
      line('trigger', s && s.stage === 'engulf' ? s.trigger : null, BLUE, s && s.side === 'BUY' ? 'close above = BUY' : 'close below = SELL', 0);
      line('swing', s && s.stage === 'engulf' ? s.ext : null, BLUE, s && s.side === 'BUY' ? 'swing low (stop)' : 'swing high (stop)', 1);
      line('sStop', s && s.entry ? s.entry.stop : null, RED, 'setup stop', 2);
      line('sTgt', s && s.entry ? s.entry.target : null, GREEN, 'setup 2R', 2);
      // markers again on the next frame: right after the candles are replaced (timeframe change) the library can place them on the old candles
      markers(); gap(); panel(); requestAnimationFrame(markers);
    }
    chart.timeScale().subscribeVisibleLogicalRangeChange(() => requestAnimationFrame(gap));
    new ResizeObserver(gap).observe(box);
    for (const ev of ['wheel', 'mouseup', 'touchend']) box.addEventListener(ev, () => requestAnimationFrame(gap), { passive: true });
    return {
      // redraws only when something changed (Practice calls this every tick)
      update(b1, opts) {
        if (!on) return; R = scan(b1, opts);
        const sig = JSON.stringify([R.stage, R.H, R.L, R.marks, R.setup && [R.setup.stage, R.setup.trigger, R.setup.ext, R.setup.withTrend], R.pending, R.late, opts && opts.tf]);
        if (sig !== lastSig) { lastSig = sig; drawAll(); }
        requestAnimationFrame(gap); return R;
      },
      setOn(v) { on = !!v; if (!on) R = null; lastSig = null; drawAll(); },
      redraw() { lastSig = null; },
      isOn: () => on,
      result: () => R,
    };
  }

  window.OrbSetup = { scan, attach, etMin, etDay };
})();
