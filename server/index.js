// Tapeline: local momentum scanner server.
// Serves the scanner page and streams scanner data to it over a websocket.
// Settings (data source, API keys) are entered on the page and saved to settings.json.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { WebSocketServer } = require('ws');
const { Engine } = require('./engine');
const { startDemo } = require('./feeds/demo');
const { startAlpaca } = require('./feeds/alpaca');
const { startFloat } = require('./float');
const { startUpdater } = require('./updater');
const { startJournal } = require('./journal');
const { startBot } = require('./bot');
const { startBacktest } = require('./backtest');
const { startOrb } = require('./orb');
const { startPmh } = require('./pmh');
const ross = require('./ross');
const { startIndexOrb } = require('./indexOrb');
const { startPractice } = require('./practice');
const { startIg } = require('./ig');
const VERSION = require('../package.json').version;
/* global __UPDATE_REPO__ */
const UPDATE_REPO = typeof __UPDATE_REPO__ !== 'undefined' ? __UPDATE_REPO__ : (process.env.UPDATE_REPO || '');

// Trust the Windows/Mac certificate store too, so antivirus or company networks that inspect HTTPS don't break connections
try {
  const tls = require('tls');
  const sys = tls.getCACertificates('system');
  if (sys.length) tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...sys])]);
} catch {}

// --- where things live (works both as "node server/index.js" and as a packaged single-file app) ---
let isSea = false;
try { isSea = require('node:sea').isSea(); } catch {}
const root = path.join(__dirname, '..');
const dataDir = process.env.DATA_DIR || (isSea ? path.join(require('os').homedir(), 'Tapeline') : path.join(root, 'data'));
// cloud mode: Tapeline on a web server, behind a password (TAPELINE_PASSWORD)
const CLOUD = !!process.env.TAPELINE_CLOUD;
fs.mkdirSync(dataDir, { recursive: true });
const settingsFile = path.join(dataDir, 'settings.json');

// optional .env (developer use); settings.json from the page wins
try {
  for (const line of fs.readFileSync(path.join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}
const env = process.env;
const PORT = +env.PORT || 8080;

const DEFAULTS = { feed: env.FEED === 'alpaca' ? 'alpaca' : 'demo', alpacaKey: env.ALPACA_KEY || '', alpacaSecret: env.ALPACA_SECRET || '',
  alpacaFeed: (env.ALPACA_FEED || 'sip').toLowerCase(), paper: (env.ALPACA_PAPER || 'true') !== 'false', fmpKey: env.FMP_KEY || '',
  minPrice: +env.MIN_PRICE || 0.5, maxPrice: +env.MAX_PRICE || 100, runStep: 5 };
let settings = { ...DEFAULTS };
try { Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile, 'utf8'))); } catch {}
const saveSettings = () => fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
const publicSettings = () => ({ feed: settings.feed, alpacaFeed: settings.alpacaFeed, paper: settings.paper, minPrice: settings.minPrice, maxPrice: settings.maxPrice, runStep: settings.runStep,
  hasAlpaca: !!(settings.alpacaKey && settings.alpacaSecret), keyHint: settings.alpacaKey ? '••••' + settings.alpacaKey.slice(-4) : '', hasFmp: !!settings.fmpKey });

let status = '';
const logFile = path.join(dataDir, 'tapeline.log');
try { if (fs.statSync(logFile).size > 2e6) fs.unlinkSync(logFile); } catch {}
const log = msg => { status = msg; const line = new Date().toLocaleTimeString('en-GB') + '  ' + msg; console.log(line); try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + line + '\n'); } catch {} };
// if anything goes badly wrong, write it to the log and keep the window open so the reason can be read
function fatal(e) {
  const msg = (e && e.stack) || String(e);
  try { fs.appendFileSync(logFile, new Date().toISOString() + ' CRASH ' + msg + '\n'); } catch {}
  console.log('\n  Tapeline hit an error and stopped:\n\n  ' + msg.split('\n').slice(0, 6).join('\n  ') + '\n\n  This is saved in ' + logFile + '\n  Press Enter to close this window.');
  if (process.env.TAPELINE_CLOUD || !process.stdin.isTTY) process.exit(1);
  try { process.stdin.resume(); process.stdin.once('data', () => process.exit(1)); } catch { process.exit(1); }
}
process.on('uncaughtException', fatal);
// Windows: clicking inside the console window ("QuickEdit") freezes the app until Enter is pressed,
// which looks like "Disconnected". Turn QuickEdit off for this window (harmless if it fails).
if (process.platform === 'win32' && process.stdin.isTTY) {
  try {
    const ps = "$s='[DllImport(\"kernel32.dll\")]public static extern IntPtr GetStdHandle(int h);[DllImport(\"kernel32.dll\")]public static extern bool GetConsoleMode(IntPtr h,out uint m);[DllImport(\"kernel32.dll\")]public static extern bool SetConsoleMode(IntPtr h,uint m);';" +
      "$t=Add-Type -MemberDefinition $s -Name C -Namespace TL -PassThru;$h=$t::GetStdHandle(-10);$m=0;[void]$t::GetConsoleMode($h,[ref]$m);[void]$t::SetConsoleMode($h,(($m -bor 0x80) -band (-bnot 0x40)))";
    require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' }).on('error', () => {});
  } catch {}
}
process.on('unhandledRejection', e => { try { log('Background error: ' + ((e && e.message) || e)); } catch {} });
const engine = new Engine({ runStep: settings.runStep });
let feed = { name: 'Starting...', clock: () => Date.now(), stop() {} };
let generation = 0;

async function startFeed() {
  const gen = ++generation;
  try { feed.stop && feed.stop(); } catch {}
  engine.clearAll();
  histCache.clear(); s10Cache.clear();
  for (const ws of wss.clients) send(ws, { type: 'reset' });
  if (settings.feed === 'alpaca' && settings.alpacaKey && settings.alpacaSecret) {
    feed = { name: 'Connecting to Alpaca...', clock: () => Date.now(), stop() { ctl.stopped = true; } };
    const ctl = { stopped: false, sockets: [], onReconnect: () => {
      histCache.clear(); tfCache.clear(); s10Cache.clear();
      for (const ws of wss.clients) send(ws, { type: 'refreshCharts' });
    } };
    try {
      const f = await startAlpaca(engine, { cacheDir: dataDir, key: settings.alpacaKey, secret: settings.alpacaSecret, feed: settings.alpacaFeed,
        paper: settings.paper, minPrice: settings.minPrice, maxPrice: settings.maxPrice }, log, ctl);
      if (gen !== generation) { f.stop(); return; }
      feed = f;
      log(`Live: ${f.name}`);
    } catch (e) {
      if (gen !== generation || e.message === 'stopped') return;
      log('Could not connect to Alpaca: ' + e.message + '. Showing the demo feed instead. Check your keys in Settings.');
      engine.clearAll();
      feed = startDemo(engine);
      feed.name = 'Demo feed (Alpaca failed)';
    }
  } else {
    feed = startDemo(engine);
    log('Demo feed running (made-up tickers, 5x speed).');
  }
  for (const ws of wss.clients) send(ws, { type: 'reset' });
}

// --- web server ---
const pub = path.join(root, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
function readBody(req) { return new Promise((res, rej) => { let b = ''; req.on('data', c => { b += c; if (b.length > 1e5) req.destroy(); }); req.on('end', () => res(b)); req.on('error', rej); }); }
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

// trade journal: logs to the file only, so it doesn't replace the scanner's status line
const journal = startJournal({ dataDir, getSettings: () => settings, log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });

// trading bot: Alpaca paper account only
const bot = startBot({ engine, dataDir, getSettings: () => settings, saveSettings: () => saveSettings(), getBars: sym => chartBars(sym),
  log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });

// the Ross Cameron micro pullback bot: a separate bot (own settings, own order ids) on the same Alpaca PAPER account
const rossBot = startBot({ engine, dataDir, getSettings: () => settings, saveSettings: () => saveSettings(), getBars: sym => chartBars(sym),
  key: 'rossBot', tag: 'trb', defaults: ross.DEFAULTS, strategies: ross.makeStrategies(() => settings.rossBot || ross.DEFAULTS), api: '/api/ross',
  label: 'Ross bot', crossAlerts: false, tradesFile: 'ross-trades.json',
  log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });
const rossBacktest = ross.startRossBacktest({ getSettings: () => settings, log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });
const backtest = startBacktest({ getSettings: () => settings, log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });
const orb = startOrb({ getSettings: () => settings, log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });
const pmh = startPmh({ getSettings: () => settings, log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });
const indexOrb = startIndexOrb({ getSettings: () => settings, log: m => { try { fs.appendFileSync(logFile, new Date().toISOString().slice(0, 10) + ' ' + new Date().toLocaleTimeString('en-GB') + '  ' + m + '\n'); } catch {} } });
const practice = startPractice({ getSettings: () => settings, dataDir, log });
const ig = startIg({ getSettings: () => settings, saveSettings: () => saveSettings(), dataDir, log });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  if (CLOUD) {
    if (p === '/healthz') return json(res, 200, { ok: true });
    if (p === '/login') return handleLogin(req, res);
    if (p === '/logout') { res.writeHead(302, { 'Set-Cookie': 'tls=; Path=/; Max-Age=0', Location: '/login' }); return res.end(); }
    if (!authed(req)) {
      if (p.startsWith('/api/')) return json(res, 401, { error: 'Please log in again' });
      res.writeHead(302, { Location: '/login' }); return res.end();
    }
    if (p === '/api/update' || p === '/api/update/check') return json(res, 400, { error: 'The web version updates itself automatically.' });
  }
  if (await journal.handle(req, res, p, url)) return;
  if (await backtest.handle(req, res, p, readBody, json)) return;
  if (await orb.handle(req, res, p, readBody, json)) return;
  if (await pmh.handle(req, res, p, readBody, json)) return;
  if (await indexOrb.handle(req, res, p, readBody, json)) return;
  if (await ig.handle(req, res, p, url, readBody, json)) return;
  if (await practice.handle(req, res, p, url, readBody, json)) return;
  if (await rossBacktest.handle(req, res, p, readBody, json)) return;
  if (await rossBot.handle(req, res, p, readBody, json)) return;
  if (await bot.handle(req, res, p, readBody, json)) return;
  if (p === '/journal') p = '/journal.html';
  if (p === '/bot') p = '/bot.html';
  if (p === '/ross') p = '/ross.html';
  if (p === '/stake') p = '/stake.html';
  if (p === '/trade') p = '/trade.html';
  if (p === '/practice') p = '/practice.html';
  if (p === '/api/settings') {
    // custom header blocks other websites from changing settings through your browser
    if (req.headers['x-tapeline'] !== '1') return json(res, 403, { error: 'forbidden' });
    if (req.method === 'GET') return json(res, 200, { ...publicSettings(), status, floatStatus: floatState ? floatState.status : '', newsStatus: typeof wiresState !== 'undefined' ? wiresState.status : '' });
    if (req.method === 'POST') {
      let body; try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad request' }); }
      const feedKey = () => JSON.stringify([settings.feed, settings.alpacaFeed, settings.paper, settings.alpacaKey, settings.alpacaSecret, settings.minPrice, settings.maxPrice]);
      const before = feedKey();
      if (body.feed === 'demo' || body.feed === 'alpaca') settings.feed = body.feed;
      if (body.alpacaFeed === 'sip' || body.alpacaFeed === 'iex') settings.alpacaFeed = body.alpacaFeed;
      if (typeof body.paper === 'boolean') settings.paper = body.paper;
      for (const k of ['alpacaKey', 'alpacaSecret', 'fmpKey']) if (typeof body[k] === 'string' && body[k].trim()) settings[k] = body[k].trim();
      if (body.clearKeys) { settings.alpacaKey = ''; settings.alpacaSecret = ''; }
      for (const k of ['minPrice', 'maxPrice']) if (isFinite(+body[k]) && +body[k] >= 0 && body[k] !== '') settings[k] = +body[k];
      if (body.runStep !== '' && body.runStep != null && +body.runStep >= 1 && +body.runStep <= 50) { settings.runStep = +body.runStep; engine.opts.runStep = settings.runStep; }
      if (settings.feed === 'alpaca' && !(settings.alpacaKey && settings.alpacaSecret)) return json(res, 400, { error: 'Enter your Alpaca key and secret first.' });
      saveSettings();
      const restart = feedKey() !== before;
      json(res, 200, { ok: true, restart, ...publicSettings() });
      if (restart) setTimeout(startFeed, 300); // reply first, then switch feeds
      return;
    }
    return json(res, 405, { error: 'method' });
  }
  if (p === '/api/ping') return json(res, 200, { ok: true, version: VERSION });
  if (p === '/api/news') {
    const sym = String(url.searchParams.get('sym') || '').toUpperCase();
    // look the stock's own headlines up straight away (at most every 2 minutes per stock), so the
    // details panel never depends on having caught them in the general feed
    if (feed.newsFor && engine.S.has(sym) && !(Date.now() - (newsLooked.get(sym) || 0) < 120e3)) {
      newsLooked.set(sym, Date.now());
      await Promise.race([feed.newsFor(sym).catch(() => 0), new Promise(r => setTimeout(r, 4000))]);
    }
    const s = engine.S.get(sym); return json(res, 200, { news: s ? (s.newsList || []) : [] });
  }
  if (p === '/api/update/check' && req.method === 'POST') {
    if (req.headers['x-tapeline'] !== '1') return json(res, 403, { error: 'forbidden' });
    await updater.check();
    const u = updater.state;
    return json(res, 200, { version: VERSION, latest: u.latest, error: u.checkError || '' });
  }
  if (p === '/api/update' && req.method === 'POST') {
    if (req.headers['x-tapeline'] !== '1') return json(res, 403, { error: 'forbidden' });
    try { updater.install().catch(() => {}); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/') p = '/index.html';
  const file = path.join(pub, path.normalize(p));
  if (!file.startsWith(pub)) { res.writeHead(403).end(); return; }
  const reply = (err, buf) => {
    if (err) { res.writeHead(404).end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  };
  if (isSea) {
    // packaged app: page files are bundled inside the .exe
    try { reply(null, Buffer.from(require('node:sea').getAsset(path.relative(pub, file).split(path.sep).join('/')))); }
    catch (e) { reply(e); }
  } else fs.readFile(file, reply);
});

// --- websocket to the screen ---
const wss = new WebSocketServer({ server, path: '/stream', verifyClient: info => !CLOUD || authed(info.req) });

// --- password login for the web version ---
const crypto = require('crypto');
const PASSWORD = process.env.TAPELINE_PASSWORD || '';
const secretFile = path.join(dataDir, 'session.key');
let SECRET; try { SECRET = fs.readFileSync(secretFile, 'utf8').trim(); } catch {}
if (!SECRET) { SECRET = crypto.randomBytes(32).toString('hex'); try { fs.writeFileSync(secretFile, SECRET); } catch {} }
const sign = v => crypto.createHmac('sha256', SECRET + PASSWORD).update(v).digest('hex');
function authed(req) {
  const m = /(?:^|;\s*)tls=([0-9]+)\.([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m || !PASSWORD) return false;
  const exp = +m[1];
  return exp > Date.now() && crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(m[1])));
}
const tries = new Map(); // ip -> [count, first try time]
const loginPage = msg => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tapeline login</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121416;color:#e9e7e2;font:16px system-ui,sans-serif}form{display:grid;gap:12px;width:min(340px,calc(100vw - 32px))}h1{margin:0 0 6px;font-size:28px}h1 b{color:#ff7a2f}input,button{font:inherit;padding:12px;border-radius:8px;border:1px solid #2c3136;background:#1a1d20;color:inherit}button{background:#ff7a2f;border-color:#ff7a2f;color:#fff;font-weight:700}p{margin:0;color:#ef5b61;min-height:1.2em}</style>
<form method="post" action="/login"><h1>Tape<b>line</b></h1><input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required><button>Log in</button><p>${msg || ''}</p></form>`;
async function handleLogin(req, res) {
  const html = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(loginPage(msg)); };
  if (!PASSWORD) return html(500, 'No password set on the server yet (TAPELINE_PASSWORD).');
  if (req.method !== 'POST') return html(200);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  const t = tries.get(ip) || [0, Date.now()];
  if (Date.now() - t[1] > 15 * 60e3) { t[0] = 0; t[1] = Date.now(); }
  if (t[0] >= 8) return html(429, 'Too many tries. Wait 15 minutes.');
  const body = new URLSearchParams(await readBody(req));
  const given = Buffer.from(sign(body.get('password') || '')), want = Buffer.from(sign(PASSWORD));
  if (!crypto.timingSafeEqual(given, want)) { t[0]++; tries.set(ip, t); await new Promise(r => setTimeout(r, 800)); return html(401, 'Wrong password.'); }
  tries.delete(ip);
  const exp = String(Date.now() + 30 * 864e5);
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.writeHead(302, { 'Set-Cookie': `tls=${exp}.${sign(exp)}; Path=/; Max-Age=${30 * 86400}; HttpOnly; SameSite=Lax${secure}`, Location: '/' });
  res.end();
}
wss.on('error', () => {}); // listen errors are handled on the http server below
const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
wss.on('connection', ws => {
  ws.charts = new Set();
  send(ws, { type: 'hello', cloud: CLOUD, version: VERSION, update: updateInfo(), feed: feed.name, status, now: feed.clock(), alerts: engine.alerts.slice(0, 600), halts: engine.halts.slice(0, 100), rows: engine.top(), xwatch: engine.xwatch || null });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    // charts: the symbols this screen has charts open for (sent whenever that changes)
    if (m.type === 'charts' && Array.isArray(m.syms)) {
      ws.charts = new Set(m.syms.filter(x => typeof x === 'string').slice(0, 24));
    }
    // longer timeframes (15 min to 1 week): candles straight from the data provider
    if (m.type === 'hist' && typeof m.sym === 'string' && HIST_TF[m.tf]) {
      histBars(m.sym, m.tf).then(h => send(ws, { type: 'hist', sym: m.sym, tf: m.tf, at: h.at, bars: h.bars }));
    }
    if (m.type === 'chart' && typeof m.sym === 'string') {
      if (ws.charts.size < 24) ws.charts.add(m.sym);
      Promise.all([chartBars(m.sym), secBars(m.sym)]).then(([bars, s10]) => {
        if (!ws.charts.has(m.sym)) return;
        const s = engine.S.get(m.sym);
        send(ws, { type: 'bars', sym: m.sym, bars, s10, row: s ? engine.row(s) : null });
      });
    }
  });
});
// live 10s candles, with 1 minute history from the data provider in front of them
const histCache = new Map();
async function chartBars(sym) {
  const live = engine.bars(sym);
  if (!feed.history) return live;
  let h = histCache.get(sym);
  if (!h || Date.now() - h.at > 5 * 60e3) {
    try { h = { at: Date.now(), bars: await feed.history(sym) }; histCache.set(sym, h); }
    catch (e) { log(`Chart history for ${sym} failed: ${e.message}`); h = h || { bars: [] }; }
  }
  const first = live.length ? live[0].time : Infinity;
  const firstMin = Math.floor(first / 60) * 60;
  const liveMins = new Set(live.map(b => Math.floor(b.time / 60) * 60));
  const settled = Math.floor(Date.now() / 60000) * 60 - 60; // only fill minutes that have finished
  // m: a 1 minute candle from history, which the 10 second chart must not show as if it were 10 seconds
  const fill = h.bars.filter(b => b.time < firstMin || (!liveMins.has(b.time) && b.time < settled)).map(b => ({ ...b, m: 1 }));
  return fill.concat(live).sort((a, b) => a.time - b.time);
}
// 10 second candles for the hour before Tapeline started streaming this stock, built from trades
const s10Cache = new Map();
const newsLooked = new Map(); // stock -> when its own headlines were last looked up
async function secBars(sym) {
  if (!feed.trades10) return [];
  const c = s10Cache.get(sym);
  if (c) return c;
  const live = engine.bars(sym);
  const end = live.length ? live[0].time * 1000 : Date.now();
  let bars = [];
  try { bars = await feed.trades10(sym, Math.max(end - 60 * 60e3, Date.now() - 20 * 3600e3), end); }
  catch (e) { log(`10 second history for ${sym} failed: ${e.message}`); return []; }
  s10Cache.set(sym, bars);
  if (s10Cache.size > 60) s10Cache.delete(s10Cache.keys().next().value);
  return bars;
}
const HIST_TF = { '15Min': 900, '1Hour': 3600, '4Hour': 14400, '1Day': 86400, '1Week': 604800 };
const tfCache = new Map();
async function histBars(sym, tf) {
  const key = sym + '|' + tf, maxAge = HIST_TF[tf] >= 86400 ? 30 * 60e3 : 5 * 60e3;
  let h = tfCache.get(key);
  if (h && Date.now() - h.at < maxAge) return h;
  try {
    const bars = feed.historyTf ? await feed.historyTf(sym, tf) : demoHistory(sym, tf);
    const s0 = engine.S.get(sym), first = s0 && s0.bars.length ? s0.bars[0].time * 1000 : feed.clock();
    h = { at: feed.historyTf ? Date.now() : first, bars }; tfCache.set(key, h);
  } catch (e) { log(`Chart history (${tf}) for ${sym} failed: ${e.message}`); h = h || { at: Date.now(), bars: [] }; }
  return h;
}
// demo mode: made-up older candles that end where today's simulated trading begins
function demoHistory(sym, tf) {
  const s = engine.S.get(sym), sec = HIST_TF[tf];
  if (!s) return [];
  const first = s.bars.length ? s.bars[0].time : Math.floor(feed.clock() / 1000);
  const etOff = (new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })) - new Date(new Date().toLocaleString('en-US', { timeZone: 'UTC' }))) / 1000;
  const etMid = t => t - (((t + etOff) % 86400) + 86400) % 86400;
  let seed = [...sym].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) >>> 0;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const vol = 0.035 * Math.sqrt(sec / 86400), out = [];
  let close = s.prev, t = sec >= 86400 ? etMid(first) - (sec === 604800 ? 7 * 86400 : 86400) : Math.floor(first / sec) * sec - sec;
  for (let i = 0; i < 260 && close > 0.05; i++) {
    const open = close * (1 + (rnd() - 0.5) * vol * 2);
    const hi = Math.max(open, close) * (1 + rnd() * vol), lo = Math.min(open, close) * (1 - rnd() * vol);
    out.push({ time: t, open, high: hi, low: lo, close, volume: Math.round((s.avg || 1e6) * (sec / 86400) * (0.4 + rnd())) });
    close = open; t -= sec;
  }
  return out.reverse();
}
engine.on('alert', a => { for (const ws of wss.clients) send(ws, { type: 'alert', a }); });
engine.on('alerts', () => { const alerts = engine.alerts.slice(0, 600); for (const ws of wss.clients) send(ws, { type: 'alerts', alerts }); });
engine.on('xwatch', x => { for (const ws of wss.clients) send(ws, { type: 'xwatch', x }); });
engine.on('halt', h => { for (const ws of wss.clients) send(ws, { type: 'halt', h }); });

// every second: refreshed rows plus the latest candles of whatever chart each screen has open
setInterval(() => {
  if (!wss.clients.size) return;
  const rows = engine.top(), upd = updateInfo();
  for (const ws of wss.clients) {
    const msg = { type: 'tick', now: feed.clock(), feed: feed.name, status, rows, update: upd };
    for (const sym of ws.charts) {
      const s = engine.S.get(sym);
      if (!s) continue;
      (msg.bars = msg.bars || {})[sym] = s.bars.slice(-2);
      (msg.chartRows = msg.chartRows || {})[sym] = engine.row(s);
    }
    send(ws, msg);
  }
}, 1000);

// fast lane for charts: every 250ms, send the latest candles of chart symbols that changed
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.charts.size) continue;
    const seen = ws.seen || (ws.seen = new Map());
    let bars = null, rows = null;
    for (const sym of ws.charts) {
      const s = engine.S.get(sym);
      if (!s || !s.ver || seen.get(sym) === s.ver) continue;
      seen.set(sym, s.ver);
      (bars = bars || {})[sym] = s.bars.slice(-2);
      (rows = rows || {})[sym] = engine.row(s);
    }
    if (bars) send(ws, { type: 'live', bars, rows });
  }
}, 250);

// new trading day: reset at 04:00 New York time when on live data
let lastReset = '';
setInterval(() => {
  if (settings.feed !== 'alpaca') return;
  const [date, time] = new Date().toLocaleString('en-CA', { timeZone: 'America/New_York', hour12: false }).split(', ');
  if (time.startsWith('04:00') && lastReset !== date) { lastReset = date; engine.resetDay(); log('New trading day: scanner reset.'); }
}, 30000);

const updater = CLOUD ? { state: {}, check: async () => {}, install: async () => { throw new Error('The web version updates itself automatically.'); } } : startUpdater({ version: VERSION, repo: UPDATE_REPO, isSea, log });
const updateInfo = () => { const u = updater.state; return u.latest ? { latest: u.latest, notes: u.notes, canSelf: u.canSelfUpdate, busy: u.busy, error: u.error, page: UPDATE_REPO ? `https://github.com/${UPDATE_REPO}/releases/latest` : '' } : null; };
const floatState = startFloat(engine, () => settings.fmpKey || '', dataDir, log, () => settings.feed === 'alpaca');
const wiresState = require('./wires').startWires(engine, log, () => settings.feed === 'alpaca');

let listenTries = 0;
server.on('error', e => {
  if (e.code === 'EADDRINUSE' && env.TAPELINE_RESTART && listenTries++ < 30) { setTimeout(() => server.listen(PORT, '127.0.0.1'), 500); return; }
  if (e.code === 'EADDRINUSE') {
    // another copy is already running: check it answers, then open it in the browser
    fetch(`http://127.0.0.1:${PORT}/api/ping`).then(r => r.ok, () => false).then(ok => {
      if (ok) { console.log(`\n  Tapeline is already running (maybe in the background).\n  Opening it in your browser: http://localhost:${PORT}\n`); openBrowser(true); setTimeout(() => process.exit(0), 8000); }
      else fatal(new Error(`Something else is using port ${PORT}, or an old copy of Tapeline is stuck. Open Task Manager, Details tab, end Tapeline.exe, then start Tapeline again.`));
    });
  }
  else fatal(e);
});
function openBrowser(force) {
  if (CLOUD || env.NO_BROWSER || (env.TAPELINE_RESTART && !force)) return;
  const url = `http://localhost:${PORT}`;
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}
server.listen(PORT, CLOUD ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`\n  Tapeline v${VERSION} is running at http://localhost:${PORT}\n  Keep this window open while you use it. Close it to stop the scanner.\n`);
  startFeed();
  openBrowser();
});
