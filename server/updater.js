// Self-update for the packaged Windows app.
// Checks the latest GitHub release; when it's newer, the Update button downloads the new
// Tapeline.exe, swaps it in place of the running one, starts it and exits.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const cmp = (a, b) => { const pa = a.replace(/^v/, '').split('.').map(Number), pb = b.replace(/^v/, '').split('.').map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); } return 0; };

function startUpdater({ version, repo, isSea, log }) {
  const state = { version, latest: null, notes: '', url: null, busy: false, error: '', canSelfUpdate: isSea && process.platform === 'win32' };
  const exe = process.execPath;
  const dir = path.dirname(exe);

  // tidy up after a previous update
  if (isSea) for (const f of ['Tapeline.old.exe', 'Tapeline.new.exe']) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }

  async function check() {
    if (!repo) return;
    try {
      const r = await fetch(`${process.env.UPDATE_API || 'https://api.github.com'}/repos/${repo}/releases/latest`, { headers: { 'User-Agent': 'Tapeline', Accept: 'application/vnd.github+json' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const asset = (j.assets || []).find(a => /^Tapeline\.exe$/i.test(a.name));
      if (j.tag_name && cmp(j.tag_name, version) > 0) {
        Object.assign(state, { latest: j.tag_name.replace(/^v/, ''), notes: (j.body || '').slice(0, 600), url: asset ? asset.browser_download_url : null });
        log(`Update available: v${state.latest}`);
      } else Object.assign(state, { latest: null, url: null });
      state.checkError = '';
    } catch (e) { state.checkError = e.message; /* offline or rate limited: try again later */ }
    state.checkedAt = Date.now();
  }
  check();
  setInterval(check, 5 * 60e3); // every 5 minutes

  async function install() {
    if (!state.canSelfUpdate) throw new Error('Automatic updates only work in the Windows app');
    if (!state.url) throw new Error('No update to install');
    if (state.busy) return;
    state.busy = true; state.error = '';
    try {
      log(`Downloading v${state.latest}...`);
      const r = await fetch(state.url, { headers: { 'User-Agent': 'Tapeline' }, redirect: 'follow' });
      if (!r.ok) throw new Error('download failed, HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 20e6 || buf[0] !== 0x4d || buf[1] !== 0x5a) throw new Error('downloaded file does not look like the app');
      const fresh = path.join(dir, 'Tapeline.new.exe'), old = path.join(dir, 'Tapeline.old.exe');
      fs.writeFileSync(fresh, buf);
      try { fs.unlinkSync(old); } catch {}
      fs.renameSync(exe, old);          // Windows lets a running .exe be renamed
      fs.renameSync(fresh, exe);
      log('Update installed. Restarting...');
      // start the new version in its own visible window (via "start" on Windows), then exit this one
      const env = { ...process.env, TAPELINE_RESTART: '1' };
      const child = process.platform === 'win32'
        ? spawn('cmd.exe', ['/c', 'start', '"Tapeline"', `"${exe}"`], { cwd: dir, detached: true, stdio: 'ignore', env, windowsVerbatimArguments: true })
        : spawn(exe, [], { cwd: dir, detached: true, stdio: 'ignore', env });
      child.unref();
      setTimeout(() => process.exit(0), 500);
    } catch (e) {
      state.busy = false; state.error = e.message;
      log('Update failed: ' + e.message);
      throw e;
    }
  }

  return { state, install, check };
}

module.exports = { startUpdater };
