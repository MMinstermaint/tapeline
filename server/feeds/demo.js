// Demo feed: made-up tickers on a simulated clock that starts at 08:30 New York time
// and runs at 5x speed. Used when FEED=demo or no API keys are set.

function startDemo(engine, { speed = 5 } = {}) {
  let seed = 20261201;
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const pick = a => a[Math.floor(rnd() * a.length)];

  // simulated clock: today 08:30 ET
  const nyNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const shift = Date.now() - nyNow.getTime();
  const d = new Date(nyNow); d.setHours(8, 30, 0, 0);
  let simT = Math.floor((d.getTime() + shift) / 60000) * 60000;

  const HEAD = [
    '{s} receives FDA clearance for its lead device', '{s} signs supply agreement worth up to ${n}M',
    '{s} reports quarterly revenue up {p}% year on year', '{s} announces strategic partnership with a top-10 retailer',
    '{s} reports positive phase 2 trial results', '{s} announces 1-for-10 reverse stock split',
    '{s} prices ${n}M registered direct offering'];
  const used = new Set();
  const mkSym = () => { let s; do { s = ''; const L = rnd() < .5 ? 3 : 4; for (let i = 0; i < L; i++) s += String.fromCharCode(65 + Math.floor(rnd() * 26)); } while (used.has(s)); used.add(s); return s; };
  const news = sym => engine.newsItem([sym], pick(HEAD).replace('{s}', sym).replace('{n}', 2 + Math.floor(rnd() * 40)).replace('{p}', 20 + Math.floor(rnd() * 180)), simT, 'Demo');

  const sim = [];
  for (let i = 0; i < 90; i++) {
    const mid = i >= 70;
    const prev = mid ? 15 + rnd() * 45 : (rnd() < .6 ? 0.6 + rnd() * 5 : 5 + rnd() * 15);
    const float = mid ? (80 + rnd() * 300) * 1e6 : (rnd() < .45 ? (1 + rnd() * 15) * 1e6 : (15 + rnd() * 120) * 1e6);
    const avg = (mid ? 2 : 0.4 + rnd() * 4) * 1e6;
    const gapper = !mid && rnd() < .16;
    const gap = gapper ? 0.1 + rnd() * 0.7 : (rnd() - .5) * 0.06;
    const sym = mkSym();
    const price = prev * (1 + gap);
    engine.setRef(sym, { prev, avg, float, vol: avg * (gapper ? 0.05 + rnd() * 0.3 : 0.002), hod: price, lod: price });
    const st = { sym, price, open: price, avg, mom: gapper && rnd() < .4 ? 20 + rnd() * 40 : 0, halted: 0, cool: 0 };
    if (gapper && rnd() < .75) news(sym);
    sim.push(st);
  }

  function tick() {
    for (const st of sim) {
      if (st.halted > 0) {
        st.halted--;
        if (!st.halted) { st.price *= 1 + (rnd() - .35) * .12; engine.halt(st.sym, false, '', simT); st.cool = 150; engine.trade(st.sym, st.price, st.avg / 400, simT); }
        continue;
      }
      if (!st.mom && rnd() < .0025 && st.price < 25) { st.mom = 15 + rnd() * 45; if (rnd() < .7) news(st.sym); }
      let drift = 0, vm = 1;
      if (st.mom > 0) { drift = .002 + rnd() * .005; vm = 6 + rnd() * 10; st.mom--; if (rnd() < .18) drift = -.012; }
      const r = (rnd() - .5) * (st.price < 5 ? .012 : .006) + drift - (st.price / st.open > 2.5 ? .004 : 0);
      // two prints per 5 second step
      for (let k = 0; k < 2; k++) {
        st.price = Math.max(.2, st.price * (1 + r / 2));
        engine.trade(st.sym, st.price, Math.round(st.avg / 9360 * vm * (0.5 + rnd())), simT + k * 2500);
      }
      if (st.cool > 0) st.cool--;
      const s = engine.S.get(st.sym);
      if (s.c5 >= 15 && st.price < 30 && !(st.cool > 0)) { st.halted = 12 + Math.floor(rnd() * 10); engine.halt(st.sym, true, 'LUDP', simT); }
    }
    simT += 5000;
    engine.now = simT;
  }

  for (let i = 0; i < 720; i++) tick(); // one hour of premarket history
  const timer = setInterval(tick, 5000 / speed);
  return { name: 'Demo feed', stop: () => clearInterval(timer), clock: () => simT };
}

module.exports = { startDemo };
