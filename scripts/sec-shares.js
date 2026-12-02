// Builds shares.json: the latest shares outstanding each US-listed company reports to the SEC
// (cover page of its 10-K, 10-Q or 20-F). Run daily by GitHub Actions and published on the
// "data" branch, because SEC refuses requests from some cloud servers (like the web version's).
const fs = require('fs');
// SEC asks automated tools to give a contact email. It's kept in the repository's private
// Actions secret SEC_CONTACT, never in this public code.
if (!process.env.SEC_CONTACT) { console.error('Add the SEC_CONTACT secret (your email) in the repository settings first.'); process.exit(1); }
const UA = 'Tapeline-Scanner ' + process.env.SEC_CONTACT;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    if (r.status === 404) return null;
    if (r.ok) return r.json();
    if (r.status === 403 && i === 3) throw new Error('SEC 403 on ' + url);
    await sleep(2000 * (i + 1));
  }
  return null;
}
(async () => {
  const tick = await get('https://www.sec.gov/files/company_tickers.json');
  const symsOf = {};
  for (const x of Object.values(tick)) {
    const t = String(x.ticker).toUpperCase().replace('-', '.');
    if (/^[A-Z]{1,5}$/.test(t)) (symsOf[x.cik_str] = symsOf[x.cik_str] || []).push(t);
  }
  const best = {};
  const keep = (cik, val, end) => { if (val > 0 && (!best[cik] || end > best[cik].end)) best[cik] = { v: val, end }; };
  const d = new Date();
  for (let i = 0; i < 8; i++) {
    const q = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 3 * i, 1));
    const frame = `CY${q.getUTCFullYear()}Q${Math.floor(q.getUTCMonth() / 3) + 1}I`;
    const j = await get(`https://data.sec.gov/api/xbrl/frames/dei/EntityCommonStockSharesOutstanding/shares/${frame}.json`);
    for (const r of (j && j.data) || []) keep(r.cik, r.val, r.end);
    await sleep(150);
  }
  console.log('companies from quarterly lists:', Object.keys(best).length);
  // the rest, one company at a time (SEC allows 10 requests a second; stay under that)
  // a number more than ~13 months old is likely out of date (share counts change), so leave it out
  const cutoff = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
  const missing = Object.keys(symsOf).filter(cik => !best[cik] || best[cik].end < cutoff);
  console.log('looking up one by one:', missing.length);
  let n = 0;
  for (const cik of missing) {
    try {
      // all of the company's tagged numbers in one call; take the newest share count from the cover page,
      // the balance sheet (US GAAP) or, for foreign companies, the IFRS equivalent
      const j = await get(`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`);
      const f = (j && j.facts) || {};
      for (const [tax, tag] of [['dei', 'EntityCommonStockSharesOutstanding'], ['us-gaap', 'CommonStockSharesOutstanding'], ['ifrs-full', 'NumberOfSharesOutstanding'], ['ifrs-full', 'NumberOfSharesIssued']]) {
        for (const x of (f[tax] && f[tax][tag] && f[tax][tag].units && f[tax][tag].units.shares) || []) keep(cik, x.val, x.end);
      }
    } catch (e) { console.log(e.message); }
    if (++n % 500 === 0) console.log(n);
    await sleep(130);
  }
  const shares = {};
  for (const [cik, b] of Object.entries(best)) if (b.end >= cutoff) for (const t of symsOf[cik] || []) shares[t] = [b.v, b.end];
  fs.writeFileSync('shares.json', JSON.stringify({ date: new Date().toISOString().slice(0, 10), shares }));
  console.log('tickers written:', Object.keys(shares).length);
})().catch(e => { console.error(e); process.exit(1); });
