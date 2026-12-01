// Trade journal: stores fills, trade notes and tags in journal.json next to settings.json,
// syncs filled orders from the Alpaca account, and serves 1 minute candles for a trade's chart.
const fs = require('fs');
const path = require('path');

const DATA = 'https://data.alpaca.markets';
const EMPTY = () => ({ fills: [], trades: {}, days: {}, lastSync: '' });

function startJournal({ dataDir, getSettings, log }) {
  const file = path.join(dataDir, 'journal.json');
  let J = EMPTY();
  try { J = { ...J, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  let saving = Promise.resolve();
  const save = () => {
    // write to a temp file then rename, so a crash mid-write never loses the journal
    saving = saving.then(() => fs.promises.writeFile(file + '.tmp', JSON.stringify(J)).then(() => fs.promises.rename(file + '.tmp', file))).catch(e => log('Journal save failed: ' + e.message));
    return saving;
  };

  const keys = () => {
    const s = getSettings();
    if (!(s.alpacaKey && s.alpacaSecret)) throw new Error('Add your Alpaca key and secret in Tapeline Settings first.');
    return { H: { 'APCA-API-KEY-ID': s.alpacaKey, 'APCA-API-SECRET-KEY': s.alpacaSecret }, trading: s.paper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets', feed: s.alpacaFeed === 'iex' ? 'iex' : 'sip', paper: !!s.paper };
  };
  async function get(url, H) {
    let r;
    try { r = await fetch(url, { headers: H }); }
    catch (e) { throw new Error(`can't reach ${new URL(url).host}. Check your internet connection`); }
    if (r.status === 401 || r.status === 403) throw new Error('Alpaca rejected the keys. Check them, and the paper trading tick box, in Settings');
    if (!r.ok) throw new Error(`Alpaca ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }

  // Pull every fill since the last sync (first time: the last 2 years).
  async function sync() {
    const { H, trading, paper } = keys();
    const after = J.lastSync ? new Date(Date.parse(J.lastSync) - 3 * 864e5).toISOString() : new Date(Date.now() - 730 * 864e5).toISOString();
    const have = new Set(J.fills.map(f => f.id));
    let token = '', added = 0, pages = 0, newest = J.lastSync;
    do {
      const list = await get(`${trading}/v2/account/activities/FILL?after=${encodeURIComponent(after)}&direction=asc&page_size=100${token ? '&page_token=' + encodeURIComponent(token) : ''}`, H);
      if (!Array.isArray(list) || !list.length) break;
      for (const a of list) {
        const id = 'alpaca:' + a.id;
        if (a.transaction_time > (newest || '')) newest = a.transaction_time;
        if (have.has(id) || !a.symbol || !(+a.qty > 0) || !(+a.price > 0)) continue;
        have.add(id); added++;
        J.fills.push({ id, t: Date.parse(a.transaction_time), sym: a.symbol, side: a.side === 'buy' ? 'B' : 'S', qty: +a.qty, price: +a.price, fee: 0, src: paper ? 'Alpaca paper' : 'Alpaca' });
      }
      token = list.length === 100 ? list[list.length - 1].id : '';
    } while (token && ++pages < 200);
    J.lastSync = newest || new Date().toISOString();
    await save();
    log(`Journal: synced ${added} new fills from Alpaca.`);
    return added;
  }

  async function bars(sym, from, to) {
    const { H, feed } = keys();
    let token = '', out = [], pages = 0;
    do {
      const j = await get(`${DATA}/v2/stocks/bars?symbols=${encodeURIComponent(sym)}&timeframe=1Min&start=${new Date(from).toISOString()}&end=${new Date(to).toISOString()}&limit=10000&adjustment=raw&feed=${feed}&sort=asc${token ? '&page_token=' + token : ''}`, H);
      for (const b of ((j.bars || {})[sym] || [])) out.push({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
      token = j.next_page_token;
    } while (token && ++pages < 5);
    return out;
  }

  const readBig = req => new Promise((res, rej) => { const parts = []; let n = 0; req.on('data', c => { n += c.length; if (n > 50e6) req.destroy(); else parts.push(c); }); req.on('end', () => res(Buffer.concat(parts).toString('utf8'))); req.on('error', rej); });
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

  // returns true when it handled the request
  async function handle(req, res, p, url) {
    if (!p.startsWith('/api/journal')) return false;
    // custom header blocks other websites from reading or changing your journal through your browser
    if (req.headers['x-tapeline'] !== '1') { json(res, 403, { error: 'forbidden' }); return true; }
    try {
      if (p === '/api/journal' && req.method === 'GET') {
        const s = getSettings();
        json(res, 200, { ...J, hasAlpaca: !!(s.alpacaKey && s.alpacaSecret), paper: !!s.paper });
      } else if (p === '/api/journal' && req.method === 'POST') {
        // the page sends whichever parts changed: fills (whole list), trades (notes and tags), days (daily notes)
        const b = JSON.parse(await readBig(req));
        if (Array.isArray(b.fills)) J.fills = b.fills.filter(f => f && f.id && f.sym && f.t && f.qty > 0 && f.price > 0);
        if (b.trades && typeof b.trades === 'object') J.trades = b.trades;
        if (b.days && typeof b.days === 'object') J.days = b.days;
        if (b.reset) J = EMPTY();
        await save();
        json(res, 200, { ok: true });
      } else if (p === '/api/journal/sync' && req.method === 'POST') {
        const added = await sync();
        json(res, 200, { ok: true, added, fills: J.fills, lastSync: J.lastSync });
      } else if (p === '/api/journal/bars' && req.method === 'GET') {
        const sym = String(url.searchParams.get('sym') || '').toUpperCase(), from = +url.searchParams.get('from'), to = +url.searchParams.get('to');
        if (!/^[A-Z.]{1,8}$/.test(sym) || !(from > 0) || !(to > from)) return json(res, 400, { error: 'bad request' }), true;
        json(res, 200, { bars: await bars(sym, from, to) });
      } else json(res, 404, { error: 'not found' });
    } catch (e) { json(res, 400, { error: e.message }); }
    return true;
  }
  return { handle };
}

module.exports = { startJournal };
