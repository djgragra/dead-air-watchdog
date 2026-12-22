// Wall display, view by station: the focus on one station. Run in Chromium on the real files of renderer/ with a stand-in
// for the preload API (the packaged app is NOT exercised). Invented names only.
//   node dev/e2e-wall-focus.mjs [folder for screenshots]
// Needs Playwright with a Chromium (not a dependency of the app): `npm i -g playwright` or PLAYWRIGHT_MODULE=<path>.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'daw-wall-focus-'));
fs.mkdirSync(shots, { recursive: true });
function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const tries = [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core', path.join(execSync('npm root -g').toString().trim(), 'playwright')].filter(Boolean);
  for (const m of tries) { try { return req(m); } catch { /* next */ } }
  throw new Error('Playwright not found');
}
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const inp = (id, name, stationId) => ({ id, type: 'stream', name, deviceId: '', deviceLabel: '', channelPair: 0, streamUrl: `http://s.example.org/${id}`, thresholdDb: -50, minSilenceSec: 20, enabled: true, ...(stationId ? { stationId } : {}) });
const settings = (focusSec) => ({
  language: 'en', theme: 'dark', micExplained: true, closeHintHidden: true,
  stations: [{ id: 'gr', name: 'Alpha Radio', featured: 'a1', color: '#a78bfa' }, { id: 'nw', name: 'Beta News', featured: 'b1', color: '#22d3ee' }],
  inputs: [inp('a1', 'Alpha 1', 'gr'), inp('a2', 'Alpha 2', 'gr'), inp('a3', 'Alpha 3', 'gr'), inp('b1', 'Beta main', 'nw'), inp('b2', 'Beta backup', 'nw'), inp('p1', 'Podcast')],
  display: { edgeGlow: 'wall', startInWall: false, wallNameSize: 'auto', wallLogo: 'large', wallLogoOpacity: 0.2, wallClock: 'max', view: 'stations', wallFocusSec: focusSec },
  notifications: { desktop: false, reminderMin: 0, sound: { enabled: false, volume: 0.6 }, email: { enabled: false, recipients: [] }, telegram: { enabled: false, recipients: [] }, webhook: { enabled: false }, updateAlert: false, grouping: { enabled: true, windowSec: 60, firstNow: true } },
  general: { microSilences: true, startOnBoot: false, startMinimized: false, autoStartMonitoring: false, keepAwake: false, retentionDays: 365, microRetentionDays: 30, checkUpdates: false, updateRepo: 'x/y' },
  heartbeat: { enabled: false, url: '', intervalMin: 5 }, installationName: '', snmp: { traps: false, trapPort: 1162 },
  updateState: { skipVersion: '', remindUntil: 0, lastCheck: null }, lastSeenVersion: '', window: { x: null, y: null, width: 1180, height: 780, compact: false, alwaysOnTop: false, maximized: false }
});
const mkStatus = (alarmIds = []) => ({
  running: true, overall: alarmIds.length ? 'alarm' : 'ok', counts: { ok: 6 - alarmIds.length, counting: 0, alarm: alarmIds.length, starting: 0 }, startedAt: Date.now() - 3600_000,
  inputs: ['a1', 'a2', 'a3', 'b1', 'b2', 'p1'].map((id) => ({ id, name: id, type: 'stream', enabled: true, thresholdDb: -50, minSilenceSec: 20, channelPair: 0, state: alarmIds.includes(id) ? 'alarm' : 'ok', cause: alarmIds.includes(id) ? 'silence' : null, fault: null, elapsedMs: alarmIds.includes(id) ? 30_000 : 0, remainingMs: 0, silenceStart: alarmIds.includes(id) ? Date.now() - 30_000 : null }))
});
const names = { a1: 'Alpha 1', a2: 'Alpha 2', a3: 'Alpha 3', b1: 'Beta main', b2: 'Beta backup', p1: 'Podcast' };
const initScript = ({ settings, status }) => {
  const resolved = (v) => () => Promise.resolve(v);
  const h = () => () => {};
  window.__fire = {};
  const on = (name) => (cb) => ((window.__fire[name] = cb), h());
  window.api = {
    platform: 'linux',
    settings: { get: resolved(settings), update: (p) => Promise.resolve({ ...settings, ...p }) },
    monitor: { start: resolved(status), stop: resolved(status), status: resolved(status), muteAlarm: resolved(), pause: resolved({ ok: true }), nowPlaying: resolved({}), shortcutState: resolved(null), snmpTrapState: resolved(null) },
    engine: { problem: resolved(null) }, report: { get: resolved({ from: Date.now() - 7 * 86400_000, to: Date.now(), rows: [], common: [], minInputs: 2, windowMs: 60000 }), export: resolved({ ok: false }) },
    events: { list: resolved([]), export: resolved({ ok: false }), clear: resolved() }, stats: { daily: resolved([]) }, wall: { set: resolved() },
    window: { setView: resolved(settings) }, audio: { devices: resolved({ granted: true, devices: [] }), accessStatus: resolved('granted'), testSound: resolved() },
    notifications: { test: resolved({ ok: true }) }, backup: { export: resolved({ ok: false }), import: resolved({ ok: false }) },
    logos: { all: resolved({}), set: resolved({ ok: true }), remove: resolved({ ok: true }) }, heartbeat: { test: resolved({ ok: true }) },
    updates: { check: resolved({ info: null, banner: 'none', lastCheck: null, downloaded: null }), state: resolved({ info: null, banner: 'none', lastCheck: null, downloaded: null }), download: resolved({ ok: true }), cancel: resolved(true), remind: resolved(), skip: resolved(), install: resolved({ ok: true }), reveal: resolved(), openPage: resolved(), whatsNew: resolved(null), whatsNewSeen: resolved(true) },
    delivery: { get: resolved([]) }, app: { info: resolved({ version: '0.0.0', platform: 'linux', arch: 'x64', packaged: true, host: 'PC', logsDir: '' }), openExternal: resolved(), supportInfo: resolved(''), openLogs: resolved() },
    on: { status: on('status'), levels: on('levels'), eventsChanged: on('eventsChanged'), updateAvailable: on('updateAvailable'), updateProgress: on('updateProgress'), settingsChanged: on('settingsChanged'), delivery: on('delivery'), wallExit: on('wallExit'), nowPlaying: on('nowPlaying'), engineProblem: on('engineProblem') }
  };
};

const { chromium } = loadPlaywright();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
let failed = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed++; };
const errors = [];
async function open(focusSec = 60) {
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(initScript, { settings: settings(focusSec), status: mkStatus() });
  await page.goto(`${base}/renderer/index.html`);
  await page.waitForSelector('.nav__item', { state: 'attached' });
  await page.click('#wallBtn');
  await page.waitForFunction(() => document.body.classList.contains('wall'));
  await page.waitForTimeout(400);
  return { ctx, page };
}
const setStatus = (page, alarmIds) => page.evaluate(({ st }) => window.__fire.status(st), { st: mkStatus(alarmIds) });
const shown = (page) => page.evaluate(() => [...document.getElementById('tiles').children].filter((c) => !c.hidden).map((c) => c.dataset.station ? `station:${c.dataset.station}` : c.dataset.id));
const vis = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); return !!e && !e.classList.contains('hidden') && getComputedStyle(e).display !== 'none'; }, sel);

// 1. full view: one tile per station + the free stream; no stream tiles, no summary repeated
{
  const { ctx, page } = await open();
  let s = await shown(page);
  check(s.join() === 'station:gr,station:nw,p1', `wall, all stations: ${s.join()}`);
  check(!(await vis(page, '#wallFocus')) && !(await vis(page, '#wallChips')), 'no focus bar and no chips in the full view');

  // 2. a click puts a station in focus: only its streams (3, not 4), header + chips of the others
  await page.click('.tile--station[data-station="gr"]');
  await page.waitForTimeout(300);
  s = await shown(page);
  check(s.join() === 'a1,a2,a3', `focus on Alpha Radio: only its 3 streams are tiles (${s.join()}), no summary tile`);
  check(await vis(page, '#wallFocus') && (await page.textContent('#wallFocusName')) === 'Alpha Radio', 'header with the name of the station');
  check((await page.textContent('#wallFocusSub')).includes('3 of 3'), `header sub: ${await page.textContent('#wallFocusSub')}`);
  const chips = await page.$$eval('#wallChips .wallchip', (b) => b.map((x) => x.textContent.trim()));
  check(chips.join() === 'Beta News,Podcast', `chips of the others: ${chips.join()}`);
  const box = await page.evaluate(() => { const g = document.getElementById('tiles').getBoundingClientRect(); const c = document.getElementById('wallChips').getBoundingClientRect(); return { gridBottom: g.bottom, chipsTop: c.top, chipsBottom: c.bottom, h: innerHeight }; });
  check(box.chipsTop >= box.gridBottom - 1 && box.chipsBottom <= box.h + 1, 'the chips are under the grid and inside the screen');
  await page.screenshot({ path: path.join(shots, 'focus-ok.png') });

  // 3. a chip changes the focus, the back button leaves it
  await page.click('#wallChips .wallchip:first-child');
  await page.waitForTimeout(200);
  s = await shown(page);
  check(s.join() === 'b1,b2', `chip: focus moves to Beta News (${s.join()})`);
  await page.click('#wallBack');
  await page.waitForTimeout(200);
  s = await shown(page);
  check(s.join() === 'station:gr,station:nw,p1' && !(await vis(page, '#wallFocus')), 'back: all stations again');

  // 4. Escape leaves the focus first, then the wall display
  await page.click('.tile--station[data-station="nw"]');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check(!(await vis(page, '#wallFocus')) && (await page.evaluate(() => document.body.classList.contains('wall'))), 'Escape: leaves the focus, the wall display stays');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check(!(await page.evaluate(() => document.body.classList.contains('wall'))), 'second Escape: leaves the wall display');
  await ctx.close();
}

// 5. dead air elsewhere ends the focus at once; the station in dead air stands apart (its streams, with the station name), no summary tile
{
  const { ctx, page } = await open();
  await page.click('.tile--station[data-station="gr"]');
  await page.waitForTimeout(200);
  await setStatus(page, ['b1']);
  await page.waitForTimeout(300);
  const s = await shown(page);
  check(!(await vis(page, '#wallFocus')), 'dead air on another station: the focus ends by itself');
  check(s.join() === 'station:gr,b1,b2,p1', `full view with the station in dead air open: ${s.join()}`);
  const chip = await page.$eval('[data-id="b1"] .tile__chip', (e) => ({ text: e.textContent, shown: getComputedStyle(e).display !== 'none' }));
  check(chip.text === 'Beta News' && chip.shown, 'its streams carry the name of the station');
  await page.screenshot({ path: path.join(shots, 'alarm-open-station.png') });
  // alarm in the station that is in focus: the focus stays
  await setStatus(page, []);
  await page.waitForTimeout(200);
  await page.click('.tile--station[data-station="gr"]');
  await setStatus(page, ['a2']);
  await page.waitForTimeout(300);
  check(await vis(page, '#wallFocus') && (await page.textContent('#wallFocusState')).length > 0, 'dead air in the station in focus: the focus stays');
  // a chip turns red for a problem that is not (yet) critical
  await ctx.close();
}

// 6. the focus goes back by itself after the chosen time; a touch keeps it
{
  const { ctx, page } = await open(30);
  await page.click('.tile--station[data-station="gr"]');
  await page.waitForTimeout(150);
  await page.evaluate(() => { const real = Date.now; const at = real(); Date.now = () => real() + 31_000 - (real() - at) * 0; });
  await page.waitForTimeout(1300);
  check(!(await vis(page, '#wallFocus')), 'after the time (30 s) the screen goes back to all stations');
  await ctx.close();
}
{
  const { ctx, page } = await open(0);
  await page.click('.tile--station[data-station="gr"]');
  await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 3_600_000; });
  await page.waitForTimeout(1300);
  check(await vis(page, '#wallFocus'), 'with "Never" the focus stays');
  await ctx.close();
}

// 7. outside the wall display a click still opens and closes the station
{
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
  const page = await ctx.newPage();
  await page.addInitScript(initScript, { settings: settings(60), status: mkStatus() });
  await page.goto(`${base}/renderer/index.html`);
  await page.waitForSelector('.nav__item', { state: 'attached' });
  await page.waitForTimeout(300);
  await page.click('.tile--station[data-station="gr"]');
  await page.waitForTimeout(150);
  let s = await shown(page);
  check(s.join() === 'station:gr,a1,a2,a3,station:nw,p1', `dashboard: the station opens under its tile (${s.join()})`);
  await page.click('.tile--station[data-station="gr"]');
  s = await shown(page);
  check(s.join() === 'station:gr,station:nw,p1', 'dashboard: closes again');
  await ctx.close();
}
await browser.close();
server.close();
check(errors.length === 0, `no error in the window console${errors.length ? `: ${errors.join(' | ')}` : ''}`);
console.log(`screenshots in ${shots}`);
process.exit(failed ? 1 : 0);
