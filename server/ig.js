// IG spread betting connection for the Trade page (Joshua, 2026-12-06).
// DEMO ACCOUNT ONLY: the address below is IG's demo API. Going live needs a deliberate code change,
// which only happens when Joshua asks for it.
//
// Login details (API key, IG username, password) are kept in settings.json next to the Alpaca keys and never
// sent back to the page. Prices are polled (one request every ~1.5 s at most, shared by every open page) and
// turned into candles here, on top of IG's own minute bars for today, so IG's weekly price-history allowance
// is barely touched.
const fs = require('fs');
const path = require('path');

const BASE = process.env.IG_BASE || 'https://demo-api.ig.com/gateway/deal';
const DEMO = true;

function startIg({ getSettings, saveSettings, dataDir, log }) {
  let sess = null; // { cst, xst, accountId, accountName, at }
  let loginP = null;
  const quotes = new Map(); // epic -> { at, q }
  const ticks = new Map(); // epic -> { day, bars: Map(minuteSec -> bar) } built from polled prices
  const histFile = path.join(dataDir, 'ig-bars.json');
  let hist = {}; try { hist = JSON.parse(fs.readFileSync(histFile, 'utf8')); } catch {}
  const saveHist = () => fs.promises.writeFile(histFile, JSON.stringify(hist)).catch(() => {});

  const cfg = () => getSettings().ig || {};
  const configured = () => { const c = cfg(); return !!(c.apiKey && c.identifier && c.password); };

  async function call(method, p, { version = 1, body, auth = true, retry = true, del = false } = {}) {
    const c = cfg();
    const h = { 'X-IG-API-KEY': c.apiKey, 'Content-Type': 'application/json; charset=UTF-8', Accept: 'application/json; charset=UTF-8', Version: String(version) };
    if (auth) {
      if (!sess) await login();
      else if (sess.oauth && Date.now() > sess.oauth.exp) await refresh();
      if (sess.oauth) { h.Authorization = 'Bearer ' + sess.oauth.access; if (sess.accountId) h['IG-ACCOUNT-ID'] = sess.accountId; }
      else { h.CST = sess.cst; h['X-SECURITY-TOKEN'] = sess.xst; }
    }
    if (del) h._method = 'DELETE'; // IG's way of sending a DELETE with a body
    let r;
    try { r = await fetch(BASE + p, { method: del ? 'POST' : method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) }); }
    catch (e) { throw new Error("Can't reach IG. Check the internet connection."); }
    const text = await r.text(); let j = {}; try { j = text ? JSON.parse(text) : {}; } catch {}
    if (!r.ok) {
      const code = j.errorCode || '';
      if (auth && retry && /token|security|invalid.session|client-token/i.test(code)) { sess = null; return call(method, p, { version, body, auth, retry: false, del }); }
      throw new Error(explain(code) || `IG ${r.status}${code ? ': ' + code : ''}`);
    }
    return { j, h: r.headers };
  }
  function explain(code) {
    return ({
      'error.security.invalid-details': 'IG rejected the username or password. Use your IG demo login.',
      'error.security.api-key-invalid': 'IG rejected the API key. Check it in My IG, Settings, API keys.',
      'error.security.api-key-disabled': 'That API key is switched off in My IG.',
      'error.security.account-suspended': 'IG says the account is suspended.',
      'error.public-api.exceeded-api-key-allowance': 'Too many requests to IG for a moment. Wait a minute.',
      'error.public-api.exceeded-account-allowance': 'Too many requests to IG for a moment. Wait a minute.',
      'error.public-api.exceeded-account-historical-data-allowance': "IG's weekly price-history allowance is used up. Charts will build from live prices until it resets.",
      'error.security.account-migrated': 'IG moved this login to its newer sign-in system. Use the username shown in My IG (not your email).',
      'error.security.oauth-token-invalid': 'IG ended the session. Try again.',
      'error.security.api-key-restricted': 'This API key is for a different kind of account. Create one for your demo account.',
    })[code] || '';
  }

  // IG has two ways to log in. Older logins get CST / X-SECURITY-TOKEN (session v2). Logins IG has moved to its
  // "client account" model are refused there with error.security.account-migrated and must use session v3, which
  // returns OAuth tokens (access token lasts about a minute, refreshed with the refresh token).
  let useV3 = false;
  const oauthOf = (o) => ({ access: o.access_token, refresh: o.refresh_token, exp: Date.now() + Math.max(15, (Number(o.expires_in) || 60) - 10) * 1000 });
  async function refresh() {
    const s0 = sess;
    try {
      const { j } = await call('POST', '/session/refresh-token', { auth: false, body: { refresh_token: s0.oauth.refresh } });
      if (!j.access_token) throw new Error('no token');
      if (sess === s0) sess.oauth = oauthOf(j);
    } catch { if (sess === s0) sess = null; await login(); }
  }
  async function login() {
    if (loginP) return loginP;
    loginP = (async () => {
      const c = cfg();
      if (!configured()) throw new Error('Add your IG API key, username and password first.');
      const creds = { identifier: String(c.identifier).trim(), password: c.password };
      if (!useV3) {
        try {
          const { j, h } = await call('POST', '/session', { version: 2, auth: false, body: creds });
          sess = { cst: h.get('cst'), xst: h.get('x-security-token'), accountId: j.currentAccountId, at: Date.now() };
          // use the spread betting account (IG logins can hold CFD and share dealing accounts too)
          const sb = (j.accounts || []).find(a => a.accountType === 'SPREADBET');
          if (!sb) { sess = null; throw new Error('No spread betting account on this IG login. Add one in My IG (demo).'); }
          if (sb.accountId !== sess.accountId) {
            const r = await call('PUT', '/session', { body: { accountId: sb.accountId, defaultAccount: false } });
            const x = r.h.get('x-security-token'); if (x) sess.xst = x;
            sess.accountId = sb.accountId;
          }
          sess.accountName = sb.accountName || 'Spread bet';
          log(`IG: logged in to demo spread bet account ${sess.accountId}`);
          return sess;
        } catch (e) {
          if (!/moved this login|account-migrated/.test(e.message)) throw e;
          useV3 = true;
        }
      }
      const { j } = await call('POST', '/session', { version: 3, auth: false, body: creds });
      if (!j.oauthToken || !j.oauthToken.access_token) throw new Error('IG login gave no session token. Try again.');
      sess = { oauth: oauthOf(j.oauthToken), accountId: j.accountId, clientId: j.clientId, at: Date.now() };
      // pick the spread betting account; with this kind of login every request names its account
      const { j: a } = await call('GET', '/accounts');
      const sb = (a.accounts || []).find(x => x.accountType === 'SPREADBET');
      if (!sb) { sess = null; throw new Error('No spread betting account on this IG login. Add one in My IG (demo).'); }
      sess.accountId = sb.accountId;
      sess.accountName = sb.accountName || 'Spread bet';
      log(`IG: logged in (new sign-in) to demo spread bet account ${sess.accountId}`);
      return sess;
    })();
    try { return await loginP; } finally { loginP = null; }
  }

  async function account() {
    const { j } = await call('GET', '/accounts');
    const a = (j.accounts || []).find(x => x.accountId === sess.accountId) || {};
    return { id: a.accountId, name: a.accountName || sess.accountName, currency: a.currency || 'GBP', balance: a.balance ? a.balance.balance : null, available: a.balance ? a.balance.available : null, pnl: a.balance ? a.balance.profitLoss : null, deposit: a.balance ? a.balance.deposit : null };
  }

  async function search(q) {
    const { j } = await call('GET', '/markets?searchTerm=' + encodeURIComponent(q));
    return (j.markets || []).slice(0, 25).map(m => ({ epic: m.epic, name: m.instrumentName, expiry: m.expiry, type: m.instrumentType, bid: m.bid, offer: m.offer, status: m.marketStatus }));
  }

  async function market(epic) {
    const { j } = await call('GET', '/markets/' + encodeURIComponent(epic), { version: 3 });
    const i = j.instrument || {}, d = j.dealingRules || {}, s = j.snapshot || {};
    return {
      epic, name: i.name, expiry: i.expiry, type: i.type, currency: (i.currencies || []).find(c => c.isDefault)?.code || 'GBP',
      minSize: d.minDealSize ? d.minDealSize.value : null, minStep: d.minStepDistance ? d.minStepDistance.value : null, minStop: d.minNormalStopOrLimitDistance ? d.minNormalStopOrLimitDistance : null,
      scale: s.scalingFactor || 1, bid: s.bid, offer: s.offer, high: s.high, low: s.low, status: s.marketStatus, updated: s.updateTime,
      hours: (i.openingHours && i.openingHours.marketTimes) || null, guaranteedStopPremium: i.limitedRiskPremium ? i.limitedRiskPremium.value : null,
    };
  }

  // latest price, shared: at most one IG request per market every 1.5 seconds
  async function quote(epic) {
    const c = quotes.get(epic);
    if (c && Date.now() - c.at < 1500) return c.q;
    if (c && c.p) return c.p;
    const p = (async () => {
      const { j } = await call('GET', '/markets/' + encodeURIComponent(epic), { version: 3 });
      const s = j.snapshot || {};
      const q = { epic, bid: s.bid, offer: s.offer, high: s.high, low: s.low, status: s.marketStatus, t: Date.now() };
      if (q.bid != null && q.offer != null && q.status === 'TRADEABLE') addTick(epic, (q.bid + q.offer) / 2, q.t);
      quotes.set(epic, { at: Date.now(), q });
      return q;
    })();
    quotes.set(epic, { ...(c || {}), p });
    try { return await p; } catch (e) { if (c && c.q) quotes.set(epic, { at: c.at, q: c.q }); else quotes.delete(epic); throw e; }
  }
  function addTick(epic, px, t) {
    const m = Math.floor(t / 60000) * 60, day = new Date(t).toISOString().slice(0, 10);
    let T = ticks.get(epic); if (!T || T.day !== day) ticks.set(epic, T = { day, bars: new Map() });
    const b = T.bars.get(m);
    if (b) { b.high = Math.max(b.high, px); b.low = Math.min(b.low, px); b.close = px; b.volume++; }
    else T.bars.set(m, { time: m, open: px, high: px, low: px, close: px, volume: 1 });
  }

  const mid = (x, k) => x[k] && x[k].bid != null && x[k].ask != null ? (x[k].bid + x[k].ask) / 2 : (x[k] ? x[k].bid ?? x[k].ask : null);
  const toBars = (prices) => (prices || []).map(x => ({ time: Math.floor(Date.parse(x.snapshotTimeUTC + (x.snapshotTimeUTC && !/Z$/.test(x.snapshotTimeUTC) ? 'Z' : '')) / 1000), open: mid(x, 'openPrice'), high: mid(x, 'highPrice'), low: mid(x, 'lowPrice'), close: mid(x, 'closePrice'), volume: x.lastTradedVolume || 0 })).filter(b => b.time && b.close != null);
  // today's 1 minute bars (mid prices): IG's own history once a day per market, then live ticks on top
  async function bars(epic) {
    const day = new Date().toISOString().slice(0, 10), H = hist[epic];
    let list = H && H.day === day ? H.bars : null;
    if (!list || Date.now() - (H.at || 0) > 20 * 60e3) {
      // from 13:00 UK (an hour and a half before the US open) or the last bar we already have
      const from = list && list.length ? new Date((list[list.length - 1].time + 60) * 1000) : new Date(day + 'T13:00:00Z');
      if (from < new Date()) {
        try {
          const f = from.toISOString().slice(0, 19), t = new Date().toISOString().slice(0, 19);
          const { j } = await call('GET', `/prices/${encodeURIComponent(epic)}?resolution=MINUTE&from=${f}&to=${t}&pageSize=0`, { version: 3 });
          const got = toBars(j.prices);
          list = (list || []).concat(got.filter(b => !list || !list.length || b.time > list[list.length - 1].time));
          hist[epic] = { day, at: Date.now(), bars: list, allowance: j.metadata && j.metadata.allowance ? j.metadata.allowance.remainingAllowance : null };
          saveHist();
        } catch (e) { if (!list) list = []; log('IG price history: ' + e.message); }
      }
    }
    let last = null;
    if (!list || !list.length) last = await lastSession(epic);
    const T = ticks.get(epic), out = new Map((last ? last.bars : list || []).map(b => [b.time, b]));
    const live = T && T.day === day && T.bars.size;
    if (live) for (const [m, b] of T.bars) { const o = out.get(m); out.set(m, o ? { ...o, high: Math.max(o.high, b.high), low: Math.min(o.low, b.low), close: b.close } : b); }
    return { bars: [...out.values()].sort((a, b) => a.time - b.time), allowance: last ? last.allowance : hist[epic] ? hist[epic].allowance : null, last: !!last && !live };
  }
  // nothing today yet (weekend, or before 13:00 UK): show the last 8 hours IG has, which is the end of the last
  // session. Fetched at most every 3 hours per market, so it costs ~480 points of IG's weekly allowance at most.
  async function lastSession(epic) {
    const k = epic + ':last', L = hist[k];
    if (!L || Date.now() - L.at > 3 * 3600e3) {
      try {
        const { j } = await call('GET', `/prices/${encodeURIComponent(epic)}?resolution=MINUTE&max=480&pageSize=0`, { version: 3 });
        hist[k] = { at: Date.now(), bars: toBars(j.prices), allowance: j.metadata && j.metadata.allowance ? j.metadata.allowance.remainingAllowance : null };
        saveHist();
      } catch (e) { log('IG price history: ' + e.message); if (!L) return { bars: [], allowance: null }; }
    }
    return { bars: hist[k].bars, allowance: hist[k].allowance };
  }

  // 20-day trend for the ORB setup helper: last finished daily close vs the average of the last 20 daily closes.
  // About 22 points of IG's weekly price allowance per market, fetched at most every 6 hours.
  async function trend(epic) {
    const k = epic + ':day', D = hist[k];
    if (!D || Date.now() - D.at > 6 * 3600e3) {
      try {
        const { j } = await call('GET', `/prices/${encodeURIComponent(epic)}?resolution=DAY&max=22&pageSize=0`, { version: 3 });
        hist[k] = { at: Date.now(), bars: toBars(j.prices).map(b => ({ time: b.time, close: b.close })) };
        saveHist();
      } catch (e) { log('IG daily prices: ' + e.message); if (!D) return { trend: null }; }
    }
    // today's unfinished daily candle doesn't count
    const c = hist[k].bars.filter(b => b.time < Date.now() / 1000 - 20 * 3600).map(b => b.close);
    if (c.length < 20) return { trend: null };
    const avg = c.slice(-20).reduce((a, b) => a + b, 0) / 20, prev = c[c.length - 1];
    return { trend: { dir: prev > avg ? 1 : -1, prevClose: prev, avg20: +avg.toFixed(2) } };
  }

  async function positions() {
    const { j } = await call('GET', '/positions', { version: 2 });
    return (j.positions || []).map(({ position: p, market: m }) => ({
      dealId: p.dealId, epic: m.epic, name: m.instrumentName, expiry: m.expiry, direction: p.direction, size: p.size, level: p.level,
      stop: p.stopLevel ?? null, limit: p.limitLevel ?? null, trail: p.trailingStopDistance || null, step: p.trailingStep || null, guaranteed: !!p.controlledRisk, currency: p.currency, opened: p.createdDateUTC,
      bid: m.bid, offer: m.offer, pnl: m.bid != null ? (p.direction === 'BUY' ? m.bid - p.level : p.level - m.offer) * p.size : null,
    }));
  }

  async function confirm(ref) {
    for (let i = 0; i < 6; i++) {
      try { const { j } = await call('GET', '/confirms/' + encodeURIComponent(ref)); return j; }
      catch (e) { if (i === 5) throw e; await new Promise(r => setTimeout(r, 400)); }
    }
  }
  const reason = r => ({
    INSUFFICIENT_FUNDS: 'Not enough funds in the demo account for that stake.', MARKET_CLOSED: 'The market is closed.', MARKET_CLOSED_WITH_EDITS: 'The market is closed.',
    MINIMUM_ORDER_SIZE_ERROR: 'The stake is below IG\'s minimum for this market.', ATTACHED_ORDER_LEVEL_ERROR: 'The stop or target is too close to the price.',
    STOP_DISTANCE_ERROR: 'The stop is too close to the price for IG\'s rules.', LIMIT_DISTANCE_ERROR: 'The target is too close to the price for IG\'s rules.',
    MARKET_OFFLINE: 'IG has this market offline right now.', TRAILING_STOP_NOT_ALLOWED: 'Trailing stops are switched off on your IG account. Turn them on in My IG, Settings, Preferences.',
    MINIMUM_TRAILING_STOP_DISTANCE_ERROR: 'The trailing distance is too small for IG\'s rules.', TRAILING_STOP_DISTANCE_INVALID: 'The trailing distance is too small for IG\'s rules.', REJECT_SPREADBET_ORDER_ON_CFD_ACCOUNT: 'This is not a spread betting account.',
  })[r] || (r ? 'IG rejected it: ' + r : 'IG rejected it.');

  async function open({ epic, direction, size, stop, limit, expiry, trail, step }) {
    if (!['BUY', 'SELL'].includes(direction)) throw new Error('bad direction');
    if (!(size > 0)) throw new Error('Enter a stake.');
    if (!(stop > 0)) throw new Error('Every trade needs a stop.');
    const body = { epic, expiry: expiry || 'DFB', direction, size: +(+size).toFixed(2), orderType: 'MARKET', currencyCode: 'GBP', forceOpen: true, guaranteedStop: false, stopLevel: +stop };
    // trailing stop: IG wants a distance instead of a level, plus the step it moves in
    if (trail > 0) { delete body.stopLevel; body.stopDistance = +(+trail).toFixed(1); body.trailingStop = true; body.trailingStopIncrement = step > 0 ? +step : 1; }
    if (limit > 0) body.limitLevel = +limit;
    const { j } = await call('POST', '/positions/otc', { version: 2, body });
    const c = await confirm(j.dealReference);
    if (c.dealStatus !== 'ACCEPTED') throw new Error(reason(c.reason));
    log(`IG demo: ${direction} ${size}/pt ${epic} at ${c.level}, stop ${stop}${trail > 0 ? ' (trailing ' + trail + ' pts)' : ''}${limit ? ', target ' + limit : ''}`);
    return { dealId: c.dealId, level: c.level, stop: c.stopLevel, limit: c.limitLevel };
  }
  async function close({ dealId }) {
    const p = (await positions()).find(x => x.dealId === dealId);
    if (!p) throw new Error('That position is already closed.');
    const { j } = await call('DELETE', '/positions/otc', { del: true, body: { dealId, direction: p.direction === 'BUY' ? 'SELL' : 'BUY', size: p.size, orderType: 'MARKET' } });
    const c = await confirm(j.dealReference);
    if (c.dealStatus !== 'ACCEPTED') throw new Error(reason(c.reason));
    log(`IG demo: closed ${p.epic} ${p.direction} ${p.size}/pt at ${c.level}`);
    return { level: c.level, profit: c.profit };
  }
  async function amend({ dealId, stop, limit, trail, step }) {
    const body = { stopLevel: stop > 0 ? +stop : null, limitLevel: limit > 0 ? +limit : null, trailingStop: false };
    if (trail > 0) Object.assign(body, { trailingStop: true, trailingStopDistance: +(+trail).toFixed(1), trailingStopIncrement: step > 0 ? +step : 1 });
    const { j } = await call('PUT', '/positions/otc/' + encodeURIComponent(dealId), { version: 2, body });
    const c = await confirm(j.dealReference);
    if (c.dealStatus !== 'ACCEPTED') throw new Error(reason(c.reason));
    return { stop: c.stopLevel, limit: c.limitLevel };
  }
  // closed bets for the journal, in the same shape as IG's transaction history file
  async function transactions(fromMs) {
    const from = new Date(fromMs || Date.now() - 90 * 864e5).toISOString().slice(0, 19);
    const { j } = await call('GET', `/history/transactions?type=ALL_DEAL&from=${from}&pageSize=500`, { version: 2 });
    return (j.transactions || []).map(t => ({ Summary: t.transactionType === 'DEAL' ? 'Closed position' : t.transactionType, MarketName: t.instrumentName, Reference: t.reference, 'Open level': t.openLevel, 'Close level': t.closeLevel, Size: t.size, 'PL Amount': t.profitAndLoss, 'Cash transaction': String(t.cashTransaction), DateUtc: t.dateUtc, OpenDateUtc: t.openDateUtc, CurrencyIsoCode: t.currency }));
  }

  const num = v => { const x = parseFloat(v); return isFinite(x) ? x : null; };
  async function handle(req, res, p, url, readBody, json) {
    if (!p.startsWith('/api/ig/')) return false;
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    try {
      const q = k => url.searchParams.get(k) || '';
      const body = async () => { try { return JSON.parse(await readBody(req) || '{}'); } catch { return {}; } };
      if (p === '/api/ig/status') {
        if (!configured()) return json(res, 200, { configured: false, demo: DEMO }), true;
        if (!sess) await login();
        return json(res, 200, { configured: true, demo: DEMO, account: await account(), hint: cfg().identifier }), true;
      }
      if (p === '/api/ig/settings' && req.method === 'POST') {
        const b = await body(), s = getSettings(), c = { ...(s.ig || {}) };
        if (b.clear) { delete s.ig; sess = null; saveSettings(); return json(res, 200, { ok: true, configured: false }), true; }
        for (const k of ['apiKey', 'identifier', 'password']) if (typeof b[k] === 'string' && b[k].trim()) c[k] = b[k].trim();
        // only keep the new details if IG accepts them
        const prev = s.ig; s.ig = c; sess = null;
        try { await login(); } catch (e) { if (prev) s.ig = prev; else delete s.ig; sess = null; throw e; }
        saveSettings();
        return json(res, 200, { ok: true, configured: true, demo: DEMO, account: await account() }), true;
      }
      if (p === '/api/ig/search') return json(res, 200, { markets: await search(q('q')) }), true;
      if (p === '/api/ig/market') return json(res, 200, await market(q('epic'))), true;
      if (p === '/api/ig/quote') return json(res, 200, await quote(q('epic'))), true;
      if (p === '/api/ig/bars') return json(res, 200, await bars(q('epic'))), true;
      if (p === '/api/ig/trend') return json(res, 200, await trend(q('epic'))), true;
      if (p === '/api/ig/positions') return json(res, 200, { positions: await positions() }), true;
      if (p === '/api/ig/transactions') return json(res, 200, { rows: await transactions(+q('from') || 0) }), true;
      if (req.method !== 'POST') return json(res, 405, { error: 'method' }), true;
      const b = await body();
      if (p === '/api/ig/open') return json(res, 200, await open({ epic: String(b.epic || ''), direction: b.direction, size: num(b.size), stop: num(b.stop), limit: num(b.limit), expiry: b.expiry, trail: num(b.trail), step: num(b.step) })), true;
      if (p === '/api/ig/close') return json(res, 200, await close({ dealId: String(b.dealId || '') })), true;
      if (p === '/api/ig/amend') return json(res, 200, await amend({ dealId: String(b.dealId || ''), stop: num(b.stop), limit: num(b.limit), trail: num(b.trail), step: num(b.step) })), true;
      json(res, 404, { error: 'not found' });
    } catch (e) { json(res, 400, { error: e.message }); }
    return true;
  }
  return { handle };
}

module.exports = { startIg };
