// Chart tools shared by the Trade and Practice pages (Joshua, 2026-12-06): an indicators menu and a measuring tool.
// ChartTools({ chart, candles, box, menu, ruler, store, getBars, getStake })
//   getBars() -> the candles as drawn ({time, open, high, low, close, volume}), getStake() -> £ per point or null.
(function () {
  'use strict';
  const IND = [
    { id: 'ema9', name: 'EMA 9', color: '#ffb02e', ema: 9, on: true },
    { id: 'ema20', name: 'EMA 20', color: '#2fb8ff', ema: 20 },
    { id: 'ema50', name: 'EMA 50', color: '#9be15d', ema: 50 },
    { id: 'ema200', name: 'EMA 200', color: '#e8e8e8', ema: 200 },
    { id: 'sma20', name: 'SMA 20', color: '#ff6fb5', sma: 20 },
    { id: 'bb', name: 'Bollinger bands (20, 2)', color: '#8c8cff', bb: 20 },
    { id: 'vol', name: 'Volume', pane: true },
    { id: 'macd', name: 'MACD (12, 26, 9)', pane: true },
    { id: 'rsi', name: 'RSI 14', pane: true },
  ];
  const col = v => { const e = document.createElement('i'); e.style.color = `var(${v})`; document.body.appendChild(e); const r = getComputedStyle(e).color; e.remove(); return r; };
  const alpha = (c, a) => c.replace(/^rgb\(([^)]+)\)$/, `rgba($1,${a})`);
  function emaArr(v, n) { const k = 2 / (n + 1); let a = null; return v.map(x => a = a == null ? x : a + (x - a) * k); }
  function smaArr(v, n) { let s = 0; return v.map((x, i) => { s += x; if (i >= n) s -= v[i - n]; return i >= n - 1 ? s / n : null; }); }

  window.ChartTools = function (o) {
    const L = window.LightweightCharts, { chart, candles, box } = o;
    const on = Object.assign(Object.fromEntries(IND.map(i => [i.id, !!i.on])), JSON.parse(localStorage.getItem(o.store) || '{}'));
    const S = {}; // series by id
    const up = col('--up'), down = col('--down'), mute = col('--mute');

    /* ---------- indicators menu ---------- */
    const btn = o.menu; let pop = null;
    btn.onclick = e => {
      e.stopPropagation();
      if (pop) { pop.remove(); pop = null; return; }
      pop = document.createElement('div'); pop.className = 'indpop';
      pop.innerHTML = IND.map(i => `<label><input type="checkbox" data-i="${i.id}" ${on[i.id] ? 'checked' : ''}> ${i.color ? `<i style="background:${i.color}"></i>` : '<i class="pn"></i>'}${i.name}</label>`).join('') + (o.extraMenu || '');
      const r = btn.getBoundingClientRect(); pop.style.top = (r.bottom + window.scrollY + 4) + 'px'; pop.style.left = Math.max(8, r.right + window.scrollX - 230) + 'px';
      document.body.appendChild(pop);
      pop.querySelectorAll('[data-i]').forEach(c => c.onchange = () => { on[c.dataset.i] = c.checked; localStorage.setItem(o.store, JSON.stringify(on)); rebuild(); });
      if (o.onMenu) o.onMenu(pop);
      pop.onclick = e => e.stopPropagation();
    };
    document.addEventListener('click', () => { if (pop) { pop.remove(); pop = null; } });

    function rebuild() {
      for (const k of Object.keys(S)) { try { chart.removeSeries(S[k]); } catch {} delete S[k]; }
      // panes below the price chart, in a fixed order
      let pane = 1;
      for (const i of IND) {
        if (!on[i.id]) continue;
        const line = (c, p = 0, w = 1.5) => chart.addSeries(L.LineSeries, { color: c, lineWidth: w, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, p);
        if (i.ema || i.sma) S[i.id] = line(i.color);
        else if (i.bb) { S.bbU = line(i.color, 0, 1); S.bbL = line(i.color, 0, 1); S.bbM = chart.addSeries(L.LineSeries, { color: i.color, lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }); }
        else if (i.id === 'vol') { S.vol = chart.addSeries(L.HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, pane++); }
        else if (i.id === 'macd') { const p = pane++; S.macdH = chart.addSeries(L.HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, p); S.macd = line('#2fb8ff', p); S.macdS = line('#ffb02e', p); }
        else if (i.id === 'rsi') { const p = pane++; S.rsi = line('#b06df0', p); S.rsi.createPriceLine({ price: 70, color: mute, lineWidth: 1, lineStyle: 2, axisLabelVisible: false }); S.rsi.createPriceLine({ price: 30, color: mute, lineWidth: 1, lineStyle: 2, axisLabelVisible: false }); }
      }
      // keep the price chart big: extra panes get a fixed small height
      box.style.height = ((o.baseHeight || 540) + (pane - 1) * 90) + 'px';
      setTimeout(() => { try { const ps = chart.panes(); ps.forEach((p, k) => { if (k > 0) p.setHeight(85); }); } catch {} }, 0);
      update();
    }

    function update() {
      const b = o.getBars(); if (!b) return;
      const t = b.map(x => x.time), c = b.map(x => x.close);
      const ser = (arr) => arr.map((v, k) => v == null || !isFinite(v) ? { time: t[k] } : { time: t[k], value: v });
      for (const i of IND) {
        if (!on[i.id]) continue;
        if (i.ema) S[i.id].setData(ser(emaArr(c, i.ema)));
        else if (i.sma) S[i.id].setData(ser(smaArr(c, i.sma)));
        else if (i.bb) {
          const m = smaArr(c, 20), sd = c.map((_, k) => { if (k < 19) return null; let s = 0; for (let j = k - 19; j <= k; j++) s += (c[j] - m[k]) ** 2; return Math.sqrt(s / 20); });
          S.bbM.setData(ser(m)); S.bbU.setData(ser(m.map((v, k) => v == null ? null : v + 2 * sd[k]))); S.bbL.setData(ser(m.map((v, k) => v == null ? null : v - 2 * sd[k])));
        } else if (i.id === 'vol') S.vol.setData(b.map(x => ({ time: x.time, value: x.volume || 0, color: alpha(x.close >= x.open ? up : down, .55) })));
        else if (i.id === 'macd') {
          const e12 = emaArr(c, 12), e26 = emaArr(c, 26), m = c.map((_, k) => e12[k] - e26[k]), s = emaArr(m, 9);
          S.macd.setData(ser(m)); S.macdS.setData(ser(s)); S.macdH.setData(m.map((v, k) => ({ time: t[k], value: v - s[k], color: alpha(v - s[k] >= 0 ? up : down, .6) })));
        } else if (i.id === 'rsi') {
          let ag = 0, al = 0; const r = c.map((v, k) => { if (!k) return null; const d = v - c[k - 1], g = Math.max(d, 0), l = Math.max(-d, 0); if (k <= 14) { ag += g / 14; al += l / 14; return k < 14 ? null : al ? 100 - 100 / (1 + ag / al) : 100; } ag = (ag * 13 + g) / 14; al = (al * 13 + l) / 14; return al ? 100 - 100 / (1 + ag / al) : 100; });
          S.rsi.setData(ser(r));
        }
      }
      drawM();
    }

    /* ---------- measuring tool: the Measure button, or Shift / Alt + click; click again to finish ---------- */
    const mEl = document.createElement('div'); mEl.className = 'measure'; box.appendChild(mEl);
    let mA = null, mB = null, live = false, armed = false;
    const ruler = o.ruler;
    if (ruler) ruler.onclick = () => { armed = !armed; ruler.setAttribute('aria-pressed', armed); box.style.cursor = armed ? 'crosshair' : ''; if (!armed) clear(); };
    const pt = e => { const r = box.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; const lg = chart.timeScale().coordinateToLogical(x), pr = candles.coordinateToPrice(y); return lg == null || pr == null ? null : { lg, pr }; };
    function clear() { mA = mB = null; live = false; mEl.innerHTML = ''; chart.applyOptions({ handleScroll: true, handleScale: true }); }
    function drawM() {
      if (!mA || !mB) { mEl.innerHTML = ''; return; }
      const ts = chart.timeScale(), x1 = ts.logicalToCoordinate(mA.lg), x2 = ts.logicalToCoordinate(mB.lg), y1 = candles.priceToCoordinate(mA.pr), y2 = candles.priceToCoordinate(mB.pr);
      if ([x1, x2, y1, y2].some(v => v == null)) { mEl.innerHTML = ''; return; }
      const isUp = mB.pr >= mA.pr, c = isUp ? up : down, d = mB.pr - mA.pr, pc = d / mA.pr * 100, bars = Math.round(Math.abs(mB.lg - mA.lg));
      const b = o.getBars() || [], tf = b.length > 1 ? b[b.length - 1].time - b[b.length - 2].time : 60, mins = Math.round(bars * tf / 60);
      const span = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`;
      const stake = o.getStake ? o.getStake() : null;
      const Lx = Math.min(x1, x2), T = Math.min(y1, y2), W = Math.max(1, Math.abs(x2 - x1)), H = Math.max(1, Math.abs(y2 - y1));
      const lx = Math.min(Math.max(4, Lx + W / 2 - 85), box.clientWidth - 190), ly = isUp ? Math.max(4, T - 66) : Math.min(box.clientHeight - 66, T + H + 6);
      const gbp = v => (v < 0 ? '−' : '+') + '£' + Math.abs(v).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      mEl.innerHTML = `<div class="mbox" style="left:${Lx}px;top:${T}px;width:${W}px;height:${H}px;border-color:${c};background:${alpha(c, .14)}"></div>
        <div class="lbl" style="left:${lx}px;top:${ly}px;background:${c}">${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(1)} pts  ${d >= 0 ? '+' : ''}${pc.toFixed(2)}%<span>${mA.pr.toFixed(1)} → ${mB.pr.toFixed(1)}</span><span>${bars} candles · ${span}${stake ? ` · ${gbp(d * stake)} at £${stake.toFixed(2)}/pt` : ''}</span></div>`;
    }
    box.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      if (e.altKey || e.shiftKey || (armed && !live && !mA)) { e.preventDefault(); e.stopPropagation(); const p = pt(e); if (!p) return; mA = mB = p; live = true; chart.applyOptions({ handleScroll: false, handleScale: false }); drawM(); return; }
      if (live) { e.preventDefault(); e.stopPropagation(); const p = pt(e); if (p) mB = p; live = false; chart.applyOptions({ handleScroll: true, handleScale: true }); drawM(); return; }
      if (mA) { clear(); if (armed) { armed = false; ruler.setAttribute('aria-pressed', 'false'); box.style.cursor = ''; } }
    }, true);
    box.addEventListener('mousemove', e => { if (!live) return; const p = pt(e); if (p) { mB = p; drawM(); } }, true);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') clear(); });
    chart.timeScale().subscribeVisibleLogicalRangeChange(drawM);
    new ResizeObserver(drawM).observe(box);

    rebuild();
    return { update, clear, isOn: id => !!on[id] };
  };
})();
