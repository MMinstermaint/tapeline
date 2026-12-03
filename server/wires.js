// A second news source: the press-release wires' own free RSS feeds (GlobeNewswire and PR Newswire).
// Small caps announce their catalysts through these wires. Alpaca's Benzinga feed usually carries
// them too; this catches any it misses. The stock ticker is read from the release, e.g. "(NASDAQ: ABCD)".
const FEEDS = [
  { name: 'GlobeNewswire', url: 'https://www.globenewswire.com/RssFeed/orgclass/1/feedTitle/GlobeNewswire%20-%20News%20about%20Public%20Companies' },
  { name: 'PR Newswire', url: 'https://www.prnewswire.com/rss/news-releases-list.rss' },
  { name: 'Business Wire', url: 'https://feed.businesswire.com/rss/home/?rss=G1QFDERJXkJeGVtRXw==' },
];
const US = 'NASDAQ|Nasdaq|NYSE American|NYSE MKT|NYSE Arca|NYSEAMERICAN|NYSE|AMEX|Cboe|CBOE';
const TEXT_TICKER = new RegExp(`\\((?:${US})(?:\\s*(?:GS|GM|CM|Capital Market|Global Market))?\\s*:\\s*([A-Z]{1,5})\\)`, 'g');
const CAT_TICKER = new RegExp(`^(?:${US}):([A-Z]{1,5})$`, 'i');

const decode = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();
const tag = (xml, t) => { const m = new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i').exec(xml); return m ? decode(m[1]) : ''; };

function parse(xml) {
  const out = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const it = m[0], title = tag(it, 'title'), desc = tag(it, 'description');
    const syms = new Set();
    for (const c of it.matchAll(/<category[^>]*>([\s\S]*?)<\/category>/gi)) { const k = CAT_TICKER.exec(decode(c[1])); if (k) syms.add(k[1].toUpperCase()); }
    for (const k of (title + ' ' + desc).matchAll(TEXT_TICKER)) syms.add(k[1]);
    const t = Date.parse(tag(it, 'pubDate')) || Date.now();
    if (title && syms.size) out.push({ title, t, url: tag(it, 'link'), syms: [...syms] });
  }
  return out;
}

function startWires(engine, log = console.log, enabled = () => true) {
  const state = { status: '' };
  const ok = {};
  const seen = new Set();
  async function poll() {
    if (!enabled() || !engine.S.size) return;
    for (const f of FEEDS) {
      try {
        const r = await fetch(f.url, { headers: { 'User-Agent': 'Tapeline-Scanner/1.6 (RSS reader)', Accept: 'application/rss+xml, application/xml' }, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const items = parse(await r.text());
        for (const n of items) {
          const id = n.url || n.title;
          if (seen.has(id)) continue;
          seen.add(id);
          if (Date.now() - n.t > 3 * 864e5) continue;
          engine.newsItem(n.syms, n.title, Math.min(n.t, Date.now()), f.name, n.url);
        }
        if (!ok[f.name]) log(`Press releases from ${f.name}: connected.`);
        ok[f.name] = true;
      } catch (e) {
        if (ok[f.name] !== false) log(`Press releases from ${f.name} unavailable (${e.message}).`);
        ok[f.name] = false;
      }
    }
    if (seen.size > 5000) seen.clear();
    const on = Object.keys(ok).filter(k => ok[k]);
    state.status = on.length ? 'Also reading press releases from ' + on.join(', ') + '.' : '';
  }
  setInterval(poll, 45000);
  setTimeout(poll, 5000);
  return state;
}

module.exports = { startWires, parse };
