// Dead Air Watchdog — window logic. The window never touches audio or secrets directly:
// it talks to the main process through window.api (see preload.cjs).
// © 2026 Graziano Melzi · OnAir Garage — MIT License
import { LANGS, makeT, tipUrl, siteUrl } from './i18n.js';
import { TEMPLATE_KINDS, TEMPLATE_VARS } from '../src/messages.js';
import { parseAddresses } from '../src/addresses.js';
import { moveItem } from '../src/core/order.js';
import { wallGrid } from '../src/core/wall-grid.js';
import { viewItems, logoIdFor, PALETTE } from '../src/core/stations.js';
import { resolveFocus, chipsOf, focusExpired } from '../src/core/wall-focus.js';
import { formatDuration, formatDateTime, formatDb, localeFor } from '../src/core/format.js';
import { hasTransparentEdge } from '../src/core/logo-alpha.js';
import { findCommonProblems } from '../src/core/report.js';
import { parseSnmpAddress, buildSnmpAddress, isValidOid, parseNormal, formatLabels, DEFAULT_PORT as SNMP_PORT, DEVA_OID, DEVA_LABELS } from '../src/core/snmp-address.js';

const api = window.api;
const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const METER_MIN = -80;
const METER_MAX = 0;
const MAX_INPUTS = 32;
const SNMP_FAULTS = ['timeout', 'no-such-object', 'not-a-number']; // what the SNMP watcher reports when a poll fails (src/snmp.js)
const FAULTS = ['device-ended', 'stream-error', 'stream-ended', 'stream-stalled', 'stream-nostart', 'NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError', 'ChannelsUnavailable'];

let settings = null;
let status = { running: false, overall: 'idle', counts: {}, inputs: [] };
let lang = 'en';
let t = makeT('en');
let info = { version: '' };
let chartDays = 7;
let chartInput = '';
let logInput = '';
let daily = [];
let events = [];
let logFilter = 'all';
let dirty = false;
let devices = [];
let devicesDenied = false;
let startError = null;
let upd = { view: null, phase: 'idle', pct: 0, got: 0, total: 0, error: '', after: '' }; // guided update: view from the main process + what the window is doing
let activeTab = 'inputs';
let wall = false;
let cursorTimer = null;
let logos = {}; // logo id -> PNG data URL (the library; an input points to its logo with `logo`)
let nowPlaying = {}; // input id -> song title that the stream announces (only inputs that asked for it)
const tiles = new Map(); // input id -> { root, name, type, state, sub, fault, rows }
const stationTiles = new Map(); // station id -> a tile of the same shape: the view by station (src/core/stations.js)
const manualOpen = {}; // station id -> true: the stations the person opened (a station with a stream in dead air is open anyway)
let visibleTiles = 0; // the tiles on screen: what the wall grid has to fit
let wallFocus = ''; // wall display by station: the station whose streams alone are shown ('' = all stations; src/core/wall-focus.js)
let wallFocusSince = 0; // when the focus was set or last touched: the screen goes back to all stations after a while

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
// element whose text follows the language (re-translated by applyI18n)
function tel(tag, cls, key) {
  const e = el(tag, cls, t(key));
  e.dataset.i18n = key;
  return e;
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// A logo with a transparent edge gets no box behind it; one that fills its picture keeps a light box (data-alpha="no").
const alphaCache = new Map(); // data URL -> true (transparent edge) | false
function markAlpha(img, src) {
  if (!img) return;
  if (!src) {
    img.removeAttribute('data-alpha');
    return;
  }
  if (alphaCache.has(src)) {
    img.dataset.alpha = alphaCache.get(src) ? 'yes' : 'no';
    return;
  }
  const probe = new Image();
  probe.onload = () => {
    let transparent = false;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(probe, 0, 0, 64, 64);
      transparent = hasTransparentEdge(ctx.getImageData(0, 0, 64, 64).data, 64, 64);
    } catch {
      /* unreadable: keeps the box */
    }
    alphaCache.set(src, transparent);
    if (img.getAttribute('src') === src) img.dataset.alpha = transparent ? 'yes' : 'no';
  };
  probe.src = src;
}

// A password (or an address that carries one) with an eye button; it opens hidden every time.
function addEye(input, { url = false } = {}) {
  if (input.parentElement?.classList.contains('pw')) return input.parentElement.querySelector('.pw__eye');
  const wrap = el('span', 'pw');
  input.replaceWith(wrap);
  const btn = el('button', 'pw__eye');
  btn.type = 'button';
  btn.append(el('span', 'ico ico--eye'));
  wrap.append(input, btn);
  const hide = (on) => {
    if (url) input.classList.toggle('is-masked', on);
    else input.type = on ? 'password' : 'text';
    btn.firstChild.className = `ico ${on ? 'ico--eye' : 'ico--eyeoff'}`;
    const label = t(on ? (url ? 'pw.showUrl' : 'pw.show') : url ? 'pw.hideUrl' : 'pw.hide');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', on ? 'false' : 'true');
  };
  btn.addEventListener('click', () => {
    const masked = url ? input.classList.contains('is-masked') : input.type === 'password';
    hide(!masked);
  });
  btn._reset = () => hide(true);
  btn._reset();
  return btn;
}
const resetEyes = () => document.querySelectorAll('.pw__eye').forEach((b) => b._reset?.());
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
const hostOf = (u) => {
  try {
    return new URL(u).host.replace(/^.*@/, '');
  } catch {
    return '';
  }
};

// ---- language and theme -------------------------------------------------------------------
function applyI18n() {
  document.documentElement.lang = lang;
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = node.dataset.n ? t(node.dataset.i18n, { n: node.dataset.n }) : t(node.dataset.i18n);
  $('aboutText').textContent = t('help.pAbout', { v: info.version });
  document.title = t('app.title');
  $('brandLink').title = t('brand.tip');
  for (const b of document.querySelectorAll('.pw__eye')) b._reset?.();
}

const media = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const pref = settings?.theme || 'dark';
  document.documentElement.dataset.theme = pref === 'auto' ? (media.matches ? 'dark' : 'light') : pref;
}
media.addEventListener('change', applyTheme);

// ---- clock ---------------------------------------------------------------------------------
function tickClock() {
  const now = new Date();
  const time = now.toLocaleTimeString(localeFor(lang), { hour12: false });
  const date = now.toLocaleDateString(localeFor(lang), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const longDate = now.toLocaleDateString(localeFor(lang), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('clockTime').textContent = $('wallClock').textContent = time;
  $('clockDate').textContent = date;
  $('wallDate').textContent = longDate;
  $('uptime').textContent = status.running && status.startedAt ? formatDuration(Date.now() - status.startedAt) : '—';
  if (wallFocus && focusExpired(wallFocusSince, Date.now(), settings?.display.wallFocusSec ?? 60)) setWallFocus('');
}

// ---- status: overall light, tiles, edge glow ------------------------------------------------
const usable = (i) => i.enabled && (i.type === 'device' ? settings.micExplained : i.type === 'snmp' ? !!parseSnmpAddress(i.streamUrl) && !!i.snmpOid : /^https?:\/\//i.test(i.streamUrl));
const configured = () => !!settings && settings.inputs.some(usable);

function faultText(reason) {
  if (SNMP_FAULTS.includes(reason)) return t(`fault.snmp-${reason}`);
  return FAULTS.includes(reason) ? t(`fault.${reason}`) : t('fault.other', { reason });
}

// the inputs that make the overall state: the ones without alerts, and the indicators not set to count, are left out
const namesOf = (state) => status.inputs.filter((i) => i.overallState === state).map((i) => i.name).join(', ');
const LIVE_STATES = ['ok', 'counting', 'alarm', 'starting', 'paused', 'audio-yes', 'audio-no']; // states in which the tile shows a level

function renderStatus() {
  const overall = status.running ? status.overall : 'idle';
  document.body.dataset.overall = overall;
  $('hero').dataset.state = overall;
  // only devices (SNMP) at fault: words about a device, not about audio
  const onlyDevices = (st) => { const l = status.inputs.filter((i) => i.overallState === st); return l.length > 0 && l.every((i) => i.type === 'snmp'); };
  const devWords = status.running && (overall === 'counting' || overall === 'alarm') && onlyDevices(overall);
  const word = overall === 'ok' ? t('overall.ok') : devWords ? t(`st.snmp.${overall}`) : t(`st.${overall}`);
  $('heroState').textContent = word;
  $('statePill').dataset.state = overall;
  $('pillText').textContent = word;
  let sub = '';
  if (overall === 'idle') sub = t('st.sub.idle');
  else if (overall === 'starting') sub = t('st.sub.starting');
  else if (overall === 'ok') sub = t(status.inputs.some((i) => i.overallState === 'ok') && status.inputs.filter((i) => i.overallState === 'ok').every((i) => i.type === 'snmp') ? 'overall.sub.snmpOk' : 'overall.sub.ok', { n: status.counts.ok || 0 });
  else if (overall === 'counting') sub = t(devWords ? 'overall.sub.snmpCounting' : 'overall.sub.counting', { names: namesOf('counting') });
  else if (overall === 'alarm') sub = t(devWords ? 'overall.sub.snmpAlarm' : 'overall.sub.alarm', { names: namesOf('alarm') });
  else if (overall === 'paused') sub = t('overall.sub.paused');
  $('heroSub').textContent = sub;
  $('wallState').textContent = overall === 'alarm' ? `${word} · ${namesOf('alarm')}` : overall === 'counting' ? `${word} · ${namesOf('counting')}` : word;

  const faulty = status.running ? status.inputs.filter((i) => i.fault && !i.silent) : []; // an input without alerts does not add its problem to the big banner
  const msg = startError || faulty.map((i) => `${i.name}: ${faultText(i.fault)}`).join(' · ');
  const fault = $('heroFault');
  fault.textContent = msg ? (startError ? msg : t('st.fault', { reason: msg })) : '';
  fault.classList.toggle('hidden', !msg);

  $('muteBtn').classList.toggle('hidden', !(status.running && status.soundPlaying));
  const btn = $('startBtn');
  btn.textContent = status.running ? t('top.stop') : t('top.start');
  btn.classList.toggle('btn--primary', !status.running);
  btn.classList.toggle('btn--stop', status.running);

  $('inputName').textContent = settings?.inputs.length ? t('tile.summary', { n: settings.inputs.length }) : t('top.notSet');
  $('setupCard').classList.toggle('hidden', configured() || status.running);

  const edge = $('edge');
  const glow = settings?.display.edgeGlow || 'wall';
  edge.dataset.state = overall;
  edge.classList.toggle('is-on', glow === 'always' || (glow === 'wall' && wall));
  renderTiles();
  tickClock();
}

// Wall display: long names. 'auto' shrinks each name (at most to half) until it fits in two lines;
// the other sizes are fixed (see style.css). Runs on every status change and on resize.
function applyDisplay() {
  const d = settings?.display || {};
  document.body.dataset.walllogo = d.wallLogo || 'large';
  document.body.dataset.wallclock = d.wallClock || 'max';
  document.body.style.setProperty('--logo-op', String(d.wallLogoOpacity ?? 0.2));
  // compact view and always on top (remembered with the window)
  const w = settings?.window || {};
  document.body.classList.toggle('compact', !!w.compact);
  for (const b of document.querySelectorAll('.js-compact')) {
    b.dataset.i18n = w.compact ? 'view.normal' : 'view.compact';
    b.textContent = t(b.dataset.i18n);
  }
  if (w.compact && $('view-dashboard').classList.contains('hidden')) showView('dashboard'); // the compact view has only the dashboard
  for (const b of document.querySelectorAll('.js-top')) {
    b.classList.toggle('is-on', !!w.alwaysOnTop);
    b.setAttribute('aria-pressed', String(!!w.alwaysOnTop));
  }
}

function fitWallNames() {
  const mode = settings?.display.wallNameSize || 'auto';
  document.body.dataset.wallname = mode;
  const shrink = (n) => {
    n.style.removeProperty('--name-scale');
    if (!wall || mode !== 'auto') return;
    let scale = 1;
    while (scale > 0.4 && n.scrollHeight > n.clientHeight + 1) {
      scale = Math.round((scale - 0.05) * 100) / 100;
      n.style.setProperty('--name-scale', scale);
    }
  };
  for (const tile of tiles.values()) shrink(tile.name);
  if (!fitWallStatus()) shrink($('wallState')); // the big line at the top ("DEAD AIR · <name>") carries a name too
}

// Wall display: the short status ("ALL OK") grows to fill the width the clock leaves free, up to the height of the
// clock; the long ones ("DEAD AIR · name") keep the size above, which shrinks the names to fit.
function fitWallStatus() {
  const n = $('wallState');
  const head = $('wallHead');
  const short = !!wall && !['alarm', 'counting'].includes(document.body.dataset.overall);
  n.classList.toggle('is-big', short);
  head.classList.remove('is-stacked');
  n.style.removeProperty('font-size');
  if (!short) return false;
  const clock = $('wallClock');
  const cap = Math.max(32, Math.round((clock.getBoundingClientRect().height || window.innerHeight * 0.17) * 1.05));
  const grow = () => {
    let size = Math.min(cap, Math.round(window.innerHeight * 0.3));
    n.style.fontSize = `${size}px`;
    while (size > 24 && n.scrollWidth > n.clientWidth + 1) {
      size = Math.floor(size * 0.95);
      n.style.fontSize = `${size}px`;
    }
    return size;
  };
  // a narrow screen (4:3) leaves little room next to the clock: the status goes on a line of its own
  if (grow() < cap * 0.55) {
    head.classList.add('is-stacked');
    grow();
  }
  return true;
}

// Wall display: puts every tile on screen. Picks the number of columns (and so rows) that gives the biggest
// tiles for what is in the window, for 1 to 32 inputs; the tile text scales with the tile (style.css).
function fitWallGrid() {
  const box = $('tiles');
  if (!wall) {
    box.style.removeProperty('grid-template-columns');
    box.style.removeProperty('grid-template-rows');
    return;
  }
  const { cols, rows } = wallGrid(visibleTiles || tiles.size, box.clientWidth, box.clientHeight);
  box.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  box.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
}

// The area of the tiles changes when the window goes full screen (an animation on the Mac), when the clock and the
// header take their size, when a font loads: the grid follows every change of the area, not only the resize of the window
// (0.2.3: on the Mac the wall display sometimes showed two rows of six almost square tiles until the window had settled).
let wallObserver = null;
function watchWallArea() {
  if (wallObserver || typeof ResizeObserver === 'undefined') return;
  wallObserver = new ResizeObserver(() => {
    if (wall) requestAnimationFrame(() => { fitWallGrid(); fitWallNames(); });
  });
  wallObserver.observe($('tiles'));
}

function buildTile() {
  const root = el('article', 'tile');
  const head = el('div', 'tile__head');
  const name = el('div', 'tile__name');
  const type = el('span', 'tile__type');
  const logo = el('img', 'tile__logo hidden');
  logo.alt = '';
  const art = el('div', 'tile__art'); // the big logo of the wall display ("Large")
  const artImg = el('img');
  artImg.alt = '';
  art.appendChild(artImg);
  const pause = el('button', 'tile__pause');
  pause.type = 'button';
  pause.append(el('span', 'ico ico--pause'));
  head.append(el('span', 'tile__dot'), logo, name, type, pause);
  const state = el('div', 'tile__state');
  const sub = el('div', 'tile__sub');
  const fault = el('div', 'tile__fault');
  const blips = el('button', 'tile__blips hidden');
  blips.type = 'button';
  const np = el('div', 'tile__np hidden'); // song title (now playing), for the streams that asked for it
  const chip = el('span', 'tile__chip hidden'); // the station of a stream (shown in the wall display, where the streams of an open station stand apart)
  const note = el('div', 'tile__note hidden'); // station: a stream is counting a silence (yellow), the alarm has not started
  const caret = el('span', 'tile__caret hidden'); // station: closed or open
  const dots = el('div', 'tile__dots hidden'); // station, closed: one dot for each stream with its state
  head.prepend(caret);
  const body = el('div', 'tile__body');
  body.append(chip, head, state, sub, dots, note, np, fault, blips);
  root.append(art, body);
  const rows = [0, 1].map(() => {
    const row = el('div', 'meter__row');
    const ch = el('span', 'meter__ch');
    const track = el('div', 'meter__track');
    const fill = el('div', 'meter__fill');
    const peak = el('div', 'meter__peak');
    const thr = el('div', 'meter__thrline');
    track.append(fill, peak, thr);
    const num = el('span', 'meter__num', '—');
    row.append(ch, track, num);
    body.appendChild(row);
    return { ch, fill, peak, thr, num, hold: { db: -120, at: 0 } };
  });
  pause.addEventListener('click', (e) => openPauseMenu(root.dataset.id, pause, e));
  blips.addEventListener('click', () => showMicroLog(root.dataset.id));
  return { root, logo, artImg, art, pause, blips, name, type, state, sub, np, fault, rows, chip, note, caret, dots };
}

function tileFor(input) {
  let tile = tiles.get(input.id);
  if (tile) return tile;
  tile = buildTile();
  tiles.set(input.id, tile);
  return tile;
}

// The tile of a station: the same shape as the one of an input, so that the dashboard, the compact view and the wall display
// draw it with the styles they already have. Clicking it opens or closes the streams under it.
function stationTileFor(station) {
  let tile = stationTiles.get(station.id);
  if (tile) return tile;
  tile = buildTile();
  tile.root.classList.add('tile--station');
  tile.root.dataset.station = station.id;
  tile.root.tabIndex = 0;
  tile.root.setAttribute('role', 'button');
  const toggle = () => {
    if (wall) { setWallFocus(station.id); return; } // wall display: only the streams of this station (setWallFocus)
    if (tile.alarm) return; // a station in dead air stays open (one that the cap kept closed can be opened by hand)
    manualOpen[station.id] = !manualOpen[station.id];
    renderTiles();
  };
  tile.root.addEventListener('click', toggle);
  tile.root.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
  });
  stationTiles.set(station.id, tile);
  return tile;
}

const pctOf = (db) => clamp(((db - METER_MIN) / (METER_MAX - METER_MIN)) * 100, 0, 100);

function resetTileMeter(tile) {
  for (const r of tile.rows) {
    r.fill.style.width = '0%';
    r.peak.style.left = '0%';
    r.num.textContent = '—';
    r.hold = { db: -120, at: 0 };
  }
}

// The logo of a tile (the one next to the name, the big one of the wall display, the soft background).
function setTileLogo(tile, logoSrc) {
  if (tile.logoSrc === logoSrc) return;
  tile.logoSrc = logoSrc;
  for (const img of [tile.logo, tile.artImg]) {
    if (logoSrc) img.src = logoSrc;
    else img.removeAttribute('src');
    markAlpha(img, logoSrc);
  }
  tile.logo.classList.toggle('hidden', !logoSrc);
  tile.root.classList.toggle('has-logo', !!logoSrc);
  if (logoSrc) tile.root.style.setProperty('--tile-logo', `url("${logoSrc}")`);
  else tile.root.style.removeProperty('--tile-logo');
}

// One input (or one stream of a station). logoId: the logo it shows (its own, or its station's); station: the station it is in, if any.
// grouped: drawn under its station tile (just its own name); else, if it is in a station, the station's name goes before it.
function updateInputTile(inp, tile, logoId, station, grouped) {
  tile.root.classList.toggle('tile--member', !!station && grouped);
  tile.chip.classList.add('hidden');
  setGroupColor(tile, station);
  tile.root.dataset.state = inp.state;
  tile.root.dataset.id = inp.id;
  const shown = station && !grouped ? inputNameWithStation(inp.name, station) : inp.name;
  tile.name.textContent = shown;
  tile.name.title = shown; // the full name, when a long one is cut
  setTileLogo(tile, logos[logoId] || '');
  const devName = inp.type === 'device' ? settings.inputs.find((i) => i.id === inp.id)?.deviceLabel : '';
  const quiet = inp.alerts === 'off' ? ` · ${t('tile.alertsOff')}` : inp.alerts === 'indicator' ? ` · ${t('tile.indicator')}` : '';
  tile.type.textContent = t(inp.type === 'device' ? 'tile.device' : inp.type === 'snmp' ? 'tile.snmp' : 'tile.stream') + quiet;
  tile.root.classList.toggle('tile--snmp', inp.type === 'snmp'); // a device has no level: no meters, its value instead
  tile.type.title = devName || ''; // the device name is a tooltip: a long name in the line pushed the name of the input out of the tile
  tile.state.textContent = t(inp.type === 'snmp' && ['ok', 'counting', 'alarm'].includes(inp.state) ? `st.snmp.${inp.state}` : `st.${inp.state}`);
  const paused = inp.state === 'paused';
  tile.pause.title = t('pause.btn');
  tile.pause.setAttribute('aria-label', t('pause.btn'));
  tile.pause.classList.toggle('hidden', !status.running || !!inp.scheduled || !LIVE_STATES.includes(inp.state));
  renderTileBlips(tile, inp.id);
  let sub = '';
  if (paused && inp.scheduled) sub = t('st.sub.scheduled', { until: new Date(inp.pausedUntil).toLocaleTimeString(localeFor(lang), { hour: '2-digit', minute: '2-digit', hour12: false }) });
  else if (paused) sub = t('st.sub.paused', { until: new Date(inp.pausedUntil).toLocaleTimeString(localeFor(lang), { hour: '2-digit', minute: '2-digit', hour12: false }) });
  else if (inp.state === 'counting') sub = t(inp.type === 'snmp' ? 'st.sub.snmpCounting' : 'st.sub.counting', { elapsed: formatDuration(inp.elapsedMs), remaining: formatDuration(inp.remainingMs) });
  else if (inp.state === 'alarm') sub = t('st.sub.alarm', { cause: t(`cause.${inp.cause || 'silence'}`), since: new Date(inp.silenceStart).toLocaleTimeString(localeFor(lang), { hour12: false }), elapsed: formatDuration(inp.elapsedMs) });
  else if (inp.state === 'ok') sub = inp.type === 'snmp' ? (inp.snmpText && inp.snmpText !== String(inp.snmpValue) ? t('st.sub.snmpOkNamed', { value: inp.snmpText }) : t('st.sub.snmpOk', { value: inp.snmpValue ?? '?' })) : t('meter.threshold', { db: inp.thresholdDb });
  if (inp.type === 'snmp' && inp.snmpValue != null && (inp.state === 'counting' || inp.state === 'alarm')) sub += ` · ${inp.snmpText && inp.snmpText !== String(inp.snmpValue) ? inp.snmpText : t('st.sub.snmpValue', { value: inp.snmpValue })}`; // what the device says, to set the normal values
  tile.sub.textContent = sub;
  tile.fault.textContent = inp.fault ? t('st.fault', { reason: faultText(inp.fault) }) : '';
  renderTileNowPlaying(tile, inp);
  const pair = inp.type === 'device' ? inp.channelPair || 0 : 0;
  const mono = inp.type === 'device' ? inp.channelMono || 0 : 0;
  tile.root.classList.toggle('tile--mono', mono > 0); // one single channel: one meter
  tile.rows[0].ch.textContent = mono ? String(mono) : pair ? String(pair * 2 + 1) : t('meter.ch1');
  tile.rows[1].ch.textContent = pair ? String(pair * 2 + 2) : t('meter.ch2');
  for (const r of tile.rows) r.thr.style.left = `${pctOf(inp.thresholdDb)}%`;
  if (!LIVE_STATES.includes(inp.state)) resetTileMeter(tile);
}

// One station: its name and logo, the worst state of its streams, and the song title and the level of the stream it shows.
// The colour of a station on its tile and on the tiles of its streams: a stripe at the side and a tint of the name.
function setGroupColor(tile, station) {
  const color = station && station.color;
  tile.root.classList.toggle('has-grp', !!color);
  if (color) tile.root.style.setProperty('--grp', color);
  else tile.root.style.removeProperty('--grp');
}

// "Giornale Radio · Nazionale"; the station is not repeated when the name has it already.
function inputNameWithStation(name, station) {
  const sname = station.name || '';
  return !sname || String(name).toLowerCase().includes(sname.toLowerCase()) ? name : `${sname} · ${name}`;
}

function updateStationTile(item, tile, byStatus) {
  const { station, members, agg, featured, open } = item;
  const stateOf = (id) => byStatus.get(id)?.state;
  const byLabel = (id) => byStatus.get(id)?.name || '';
  const featuredInput = status.inputs.find((i) => i.id === featured);
  tile.featuredId = featured;
  tile.alarm = agg.counts.alarm > 0 && !item.capped;
  tile.root.dataset.state = agg.state;
  tile.root.dataset.id = '';
  tile.root.classList.toggle('is-open', open);
  tile.root.setAttribute('aria-expanded', String(open));
  tile.caret.classList.remove('hidden');
  tile.caret.textContent = open ? '▾' : '▸';
  tile.caret.title = t(open ? 'station.close' : 'station.open');
  setGroupColor(tile, station);
  tile.name.textContent = station.name || t('station.unnamed');
  tile.name.title = station.name;
  setTileLogo(tile, logos[station.logo] || '');
  tile.type.textContent = t('station.streams', { n: agg.counts.total });
  tile.type.title = '';
  tile.state.textContent = t(`st.${agg.state}`);
  tile.pause.classList.add('hidden');
  tile.blips.classList.add('hidden');
  const c = agg.counts;
  // the dead-air and the yellow of the streams, in words, on the closed station (the open one shows each stream)
  let sub = '';
  if (c.alarm) sub = t('station.sub.alarm', { n: c.alarm, total: c.total });
  else if (c.counting) sub = t('station.sub.counting', { n: c.counting, total: c.total });
  else if (agg.state === 'ok') sub = t('station.sub.ok', { n: c.ok, total: c.total });
  tile.sub.textContent = sub;
  tile.note.textContent = c.counting && !c.alarm ? t('station.note.yellow', { n: c.counting }) : '';
  tile.note.classList.toggle('hidden', !(c.counting && !c.alarm));
  tile.fault.textContent = '';
  // a closed station shows each stream as a dot (green, yellow, red, blue paused), so a stream that turns yellow can be seen
  // and told which one it is (the name is the tooltip)
  tile.dots.classList.toggle('hidden', open || members.length < 2);
  if (!open) {
    const want = members.map((m) => ({ id: m.id, st: stateOf(m.id) || 'idle', name: byLabel(m.id) }));
    const key = want.map((w) => `${w.id}:${w.st}`).join('|');
    if (tile.dotsKey !== key) {
      tile.dotsKey = key;
      tile.dots.replaceChildren(...want.map((w) => {
        const d = el('span', 'sdot');
        d.dataset.state = w.st;
        d.title = `${w.name} · ${t(`st.${w.st}`)}`;
        return d;
      }));
    }
  }
  if (featuredInput) {
    renderTileNowPlaying(tile, featuredInput);
    for (const r of tile.rows) r.thr.style.left = `${pctOf(featuredInput.thresholdDb)}%`;
    const mono = featuredInput.type === 'device' ? featuredInput.channelMono || 0 : 0;
    tile.root.classList.toggle('tile--mono', mono > 0);
    tile.rows[0].ch.textContent = t('meter.ch1');
    tile.rows[1].ch.textContent = t('meter.ch2');
    if (!LIVE_STATES.includes(featuredInput.state)) resetTileMeter(tile);
  } else {
    resetTileMeter(tile);
  }
}

function renderTiles() {
  const box = $('tiles');
  const list = status.inputs;
  const stations = settings.stations || [];
  const byStatus = new Map(list.map((i) => [i.id, i]));
  const stationMode = settings.display.view === 'stations' && stations.length > 0;
  const stateOf = (id) => {
    const i = byStatus.get(id);
    return i && i.silent ? 'silent' : i?.state; // an input without alerts does not colour its station
  };
  const wallStations = wall && stationMode;
  // in the wall display nobody opens a station by hand: a station opens by itself in dead air, or is put in focus by a click
  const items = stationMode ? viewItems(stations, settings.inputs, stateOf, wallStations ? {} : manualOpen) : list.map((i) => ({ kind: 'input', input: i }));
  const focus = wallStations ? resolveFocus(items, wallFocus, stateOf).focus : '';
  if (wallFocus !== focus) { wallFocus = focus; wallFocusSince = 0; }
  const order = []; // what goes on screen, in order: { root, hidden }
  const stationOf = new Map();
  for (const it of items) {
    if (it.kind === 'station') {
      const tile = stationTileFor(it.station);
      updateStationTile(it, tile, byStatus);
      // in the wall display the streams of an open station (or of the one in focus) stand apart: the station tile, which
      // would only repeat them, is not drawn, and the other stations are chips at the bottom while one is in focus
      const showMembers = wallStations && focus ? it.station.id === focus : it.open;
      order.push({ root: tile.root, hidden: wallStations && (!!focus || it.open) });
      for (const m of it.members) {
        stationOf.set(m.id, { station: it.station, open: it.open });
        const inp = byStatus.get(m.id);
        if (inp) order.push({ root: tileFor(inp).root, hidden: !showMembers, input: inp, station: it.station, grouped: true, chip: wallStations && !focus && showMembers });
      }
    } else {
      const inp = byStatus.get(it.input.id);
      const mine = settings.inputs.find((x) => x.id === it.input.id);
      const st = mine && mine.stationId ? stations.find((x) => x.id === mine.stationId) : null;
      if (inp) order.push({ root: tileFor(inp).root, hidden: !!focus, input: inp, station: st || undefined, grouped: false });
    }
  }
  // tiles of inputs or stations that are gone, or of stations while the view is by input
  const live = new Set(order.map((o) => o.root));
  for (const [id, tile] of [...tiles]) {
    if (!byStatus.has(id)) { tile.root.remove(); tiles.delete(id); }
  }
  for (const [id, tile] of [...stationTiles]) {
    if (!live.has(tile.root)) {
      if (!stations.some((st) => st.id === id)) stationTiles.delete(id);
      tile.root.remove();
    }
  }
  order.forEach((o, idx) => {
    if (box.children[idx] !== o.root) box.insertBefore(o.root, box.children[idx] || null);
    o.root.hidden = o.hidden;
    if (o.input) {
      const tile = tiles.get(o.input.id);
      const own = settings.inputs.find((x) => x.id === o.input.id);
      updateInputTile(o.input, tile, logoIdFor(own || {}, o.station), o.station, o.grouped);
      if (o.chip) { tile.chip.textContent = o.station.name || t('station.unnamed'); tile.chip.classList.remove('hidden'); } // the station of this stream, above its name
    }
  });
  const more = items.filter((it) => it.capped).length;
  const banner = $('tilesMore');
  banner.textContent = more ? t('station.more', { n: more }) : '';
  banner.classList.toggle('hidden', !more);
  visibleTiles = order.filter((o) => !o.hidden).length;
  document.body.dataset.view = stationMode ? 'stations' : 'inputs';
  renderWallFocus(items, focus);
  fitWallGrid();
  fitWallNames();
}

// Wall display, view by station: the header of the station in focus and the row of chips of the others (src/core/wall-focus.js).
function renderWallFocus(items, focus) {
  const bar = $('wallFocus');
  const chips = $('wallChips');
  const on = !!focus;
  bar.classList.toggle('hidden', !on);
  chips.classList.toggle('hidden', !on);
  document.body.classList.toggle('wall-focus', on);
  if (!on) {
    chips.dataset.key = '';
    return;
  }
  const it = items.find((x) => x.kind === 'station' && x.station.id === focus);
  const { station, agg } = it;
  const c = agg.counts;
  bar.dataset.state = agg.state;
  if (station.color) bar.style.setProperty('--grp', station.color);
  else bar.style.removeProperty('--grp');
  $('wallFocusName').textContent = station.name || t('station.unnamed');
  $('wallFocusState').textContent = t(`st.${agg.state}`);
  $('wallFocusSub').textContent = c.alarm ? t('station.sub.alarm', { n: c.alarm, total: c.total }) : c.counting ? t('station.sub.counting', { n: c.counting, total: c.total }) : agg.state === 'ok' ? t('station.sub.ok', { n: c.ok, total: c.total }) : t('station.streams', { n: c.total });
  const logo = logos[station.logo] || '';
  const img = $('wallFocusLogo');
  if (logo) img.src = logo;
  else img.removeAttribute('src');
  img.classList.toggle('hidden', !logo);
  const list = chipsOf(items, focus);
  chips.setAttribute('aria-label', t('wall.others'));
  const key = list.map((x) => `${x.kind}:${x.id}:${x.state}:${x.name}`).join('|');
  if (chips.dataset.key === key) return;
  chips.dataset.key = key;
  chips.replaceChildren(...list.map((x) => {
    const b = el('button', 'wallchip');
    b.type = 'button';
    b.dataset.state = x.state;
    if (x.station && x.station.color) b.style.setProperty('--grp', x.station.color);
    const dot = el('span', 'sdot');
    dot.dataset.state = x.state;
    b.append(dot, el('span', 'wallchip__name', x.name || t('station.unnamed')));
    b.title = `${x.name} · ${t(`st.${x.state}`)}`;
    b.addEventListener('click', () => setWallFocus(x.kind === 'station' ? x.id : ''));
    return b;
  }));
}

// Puts a station in focus ('' = back to all). Only in the wall display, in the view by station.
function setWallFocus(id) {
  wallFocus = id;
  wallFocusSince = id ? Date.now() : 0;
  renderTiles();
}

// The song title of a stream (Settings → Inputs → More options → Now playing): under the state on the tile, in the
// dashboard, the compact view and the wall display. Only while the input is being monitored and not faulty.
function renderTileNowPlaying(tile, inp) {
  const title = status.running && !inp.fault && ['ok', 'counting', 'alarm', 'starting'].includes(inp.state) ? nowPlaying[inp.id] || '' : '';
  tile.np.textContent = title ? `♪ ${title}` : '';
  tile.np.title = title ? `${t('tile.nowPlaying')}: ${title}` : '';
  tile.np.classList.toggle('hidden', !title);
  tile.root.classList.toggle('has-np', !!title);
  if (tile.npTitle !== title) { tile.npTitle = title; if (wall) fitWallGrid(); }
}

function renderNowPlaying() {
  for (const inp of status.inputs) {
    const tile = tiles.get(inp.id);
    if (tile) renderTileNowPlaying(tile, inp);
  }
  for (const st of stationTiles.values()) { // a closed station shows the song title of its featured stream
    const inp = status.inputs.find((i) => i.id === st.featuredId);
    if (inp) renderTileNowPlaying(st, inp);
  }
}

// ---- micro-silences and pauses on the tiles ------------------------------------------------------------------
const startOfToday = () => new Date().setHours(0, 0, 0, 0);
function blipsOf(inputId) {
  const from = startOfToday();
  return events.filter((e) => e.kind === 'blip' && e.start >= from && (!inputId || e.inputId === inputId));
}

// Are the micro-silences of this input logged? Same rule as microSilencesOn() in src/store.js.
function microOn(inputId) {
  const own = settings?.inputs.find((i) => i.id === inputId)?.microSilences;
  return own === 'on' ? true : own === 'off' ? false : settings?.general.microSilences !== false;
}
const anyMicroOn = () => !settings || !settings.inputs.length || settings.inputs.some((i) => microOn(i.id));

function renderTileBlips(tile, inputId) {
  const list = microOn(inputId) ? blipsOf(inputId) : [];
  const b = tile.blips;
  b.classList.toggle('hidden', !list.length);
  if (!list.length) return;
  const last = list[0]; // events come newest first
  b.textContent = t('tile.blipsLast', { n: list.length, time: new Date(last.start).toLocaleTimeString(localeFor(lang), { hour: '2-digit', minute: '2-digit', hour12: false }), cause: t(`cause.${last.cause}`) });
}

function showMicroLog(inputId) {
  logFilter = 'blip';
  logInput = inputId || '';
  for (const x of document.querySelectorAll('[data-filter]')) x.classList.toggle('is-active', x.dataset.filter === 'blip');
  showView('log');
  $('logInput').value = logInput;
}

// the small menu of the pause button (maintenance): 1 hour, until tomorrow 06:00, or resume
let openMenu = null;
function closePauseMenu() {
  openMenu?.remove();
  openMenu = null;
}
function openPauseMenu(inputId, anchor, ev) {
  ev?.stopPropagation();
  const had = openMenu && openMenu._for === anchor;
  closePauseMenu();
  if (had) return;
  const inp = status.inputs.find((i) => i.id === inputId);
  if (!inp) return;
  const menu = el('div', 'menu');
  menu.setAttribute('role', 'menu');
  menu._for = anchor;
  menu.appendChild(el('div', 'menu__title', t('pause.menuTitle')));
  const item = (icon, key, mode) => {
    const b = el('button');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.append(el('span', `ico ico--${icon}`), el('span', '', t(key)));
    b.addEventListener('click', async () => {
      closePauseMenu();
      await api.monitor.pause(inputId, mode);
    });
    menu.appendChild(b);
  };
  if (inp.state === 'paused') item('play', 'pause.off', 'off');
  else {
    item('pause', 'pause.1h', '1h');
    item('pause', 'pause.tomorrow', 'tomorrow');
  }
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.top = `${Math.min(window.innerHeight - menu.offsetHeight - 8, r.bottom + 6)}px`;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, r.right - menu.offsetWidth))}px`;
  openMenu = menu;
}

function onLevels(batch) {
  if (!status.running) return;
  const now = performance.now();
  // In Settings each input shows its level, so that "which card is which" can be found by playing something into one.
  if (!$('view-settings').classList.contains('hidden')) {
    for (const [id, lv] of Object.entries(batch)) {
      const live = document.querySelector(`.input__live[data-live="${CSS.escape(id)}"]`);
      const db = Math.max(lv.rms[0] ?? -Infinity, lv.rms[1] ?? -Infinity);
      if (live) {
        live.textContent = Number.isFinite(db) ? `${formatDb(db)} dB` : '';
        live.classList.toggle('is-active', db > -60);
      }
    }
  }
  for (const [id, lv] of Object.entries(batch)) {
    const inp = status.inputs.find((i) => i.id === id);
    if (!inp) continue;
    const tile = tiles.get(id);
    if (tile) paintMeters(tile, lv, inp, now);
    for (const st of stationTiles.values()) if (st.featuredId === id) paintMeters(st, lv, inp, now); // a closed station shows the level of its featured stream
  }
}

// The two level meters of a tile: level, the colour below the threshold and above -3 dB, and the peak that is held 1.2 s.
function paintMeters(tile, lv, inp, now) {
  tile.rows.forEach((r, c) => {
    const db = lv.rms[c] ?? lv.rms[0];
    const pk = lv.peak[c] ?? lv.peak[0];
    if (db === undefined) return;
    r.fill.style.width = `${pctOf(db)}%`;
    r.fill.classList.toggle('is-low', db < inp.thresholdDb);
    r.fill.classList.toggle('is-hot', db > -3);
    r.num.textContent = formatDb(db);
    if (pk >= r.hold.db) r.hold = { db: pk, at: now };
    else if (now - r.hold.at > 1200) r.hold = { db: Math.max(pk, r.hold.db - 3), at: r.hold.at }; // hold 1.2 s, then fall
    r.peak.style.left = `${pctOf(r.hold.db)}%`;
  });
}

// ---- wall display ----------------------------------------------------------------------------
// The Save bar of Settings sticks under the top bar (which can wrap onto more lines), not behind it.
function trackTopbarHeight() {
  const bar = document.querySelector('.topbar');
  if (!bar) return;
  const apply = () => {
    const h = getComputedStyle(bar).position === 'sticky' ? bar.offsetHeight : 0; // on a narrow window the top bar scrolls away
    document.documentElement.style.setProperty('--topbar-h', `${h}px`);
  };
  apply();
  if (typeof ResizeObserver === 'function') new ResizeObserver(apply).observe(bar);
  window.addEventListener('resize', apply);
}

async function setWall(on, tell = true) {
  wall = on;
  if (!on) wallFocus = '';
  document.body.classList.toggle('wall', on);
  if (on) showView('dashboard');
  if (tell) await api.wall.set(on);
  document.body.classList.remove('idle-cursor');
  wakeCursor();
  renderStatus();
  // the window may still be changing size (full screen): look again while it settles
  for (const ms of [150, 500, 1200]) setTimeout(() => { if (wall) { fitWallGrid(); fitWallNames(); } }, ms);
}

function wakeCursor() {
  document.body.classList.remove('idle-cursor');
  clearTimeout(cursorTimer);
  if (wall) cursorTimer = setTimeout(() => document.body.classList.add('idle-cursor'), 4000);
}

// ---- statistics and chart -----------------------------------------------------------------------
function compact(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round((s / 3600) * 10) / 10}h`;
}

const NICE_MS = [30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 30 * 60e3, 3600e3, 2 * 3600e3, 6 * 3600e3, 12 * 3600e3, 24 * 3600e3];

function renderChart() {
  const box = $('chart');
  box.replaceChildren();
  const W = 720;
  const H = 230;
  const m = { l: 46, r: 8, t: 10, b: 26 };
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('role', 'img');
  const total = daily.reduce((n, d) => n + d.totalMs, 0);
  const count = daily.reduce((n, d) => n + d.count, 0);
  svg.setAttribute('aria-label', `${t('chart.title')}: ${count} · ${formatDuration(total)}`);
  const max = Math.max(...daily.map((d) => d.totalMs), 0);
  const top = NICE_MS.find((v) => v >= max) || NICE_MS.at(-1);
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const mk = (name, attrs, text) => {
    const n = document.createElementNS(SVG, name);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  for (const f of [0, 0.5, 1]) {
    const y = m.t + ph - f * ph;
    svg.appendChild(mk('line', { class: 'grid', x1: m.l, x2: W - m.r, y1: y, y2: y }));
    svg.appendChild(mk('text', { class: 'axis', x: m.l - 6, y: y + 4, 'text-anchor': 'end' }, f === 0 ? '0' : compact(top * f)));
  }
  const n = daily.length;
  const step = pw / n;
  const bw = Math.min(40, step * 0.68);
  const every = n <= 7 ? 1 : n <= 14 ? 2 : 5;
  daily.forEach((d, i) => {
    const x = m.l + i * step + (step - bw) / 2;
    if (d.count > 0) {
      const h = Math.max(3, (d.totalMs / top) * ph);
      const bar = mk('rect', { class: 'bar', x, y: m.t + ph - h, width: bw, height: h, rx: 2 });
      bar.appendChild(mk('title', {}, t('chart.tip', { date: d.date, count: d.count, total: formatDuration(d.totalMs) })));
      svg.appendChild(bar);
    }
    if ((n - 1 - i) % every === 0) svg.appendChild(mk('text', { class: 'axis', x: x + bw / 2, y: H - 8, 'text-anchor': 'middle' }, `${d.date.slice(8, 10)}/${d.date.slice(5, 7)}`));
  });
  if (count === 0) svg.appendChild(mk('text', { class: 'empty', x: W / 2, y: m.t + ph / 2 }, t('chart.empty')));
  box.appendChild(svg);
}

function renderKpis() {
  const today = daily.at(-1) || { count: 0, totalMs: 0, longestMs: 0 };
  const count = daily.reduce((n, d) => n + d.count, 0);
  const total = daily.reduce((n, d) => n + d.totalMs, 0);
  const longest = daily.reduce((m, d) => Math.max(m, d.longestMs), 0);
  const evText = (c) => (c === 1 ? t('kpi.event') : t('kpi.events', { n: c }));
  $('kpiToday').textContent = today.count ? formatDuration(today.totalMs) : t('kpi.none');
  $('kpiTodaySub').textContent = today.count ? evText(today.count) : '';
  $('kpiPeriodLabel').textContent = t('kpi.period', { n: chartDays });
  $('kpiPeriod').textContent = count ? formatDuration(total) : t('kpi.none');
  $('kpiPeriodSub').textContent = count ? evText(count) : '';
  $('kpiLongest').textContent = longest ? formatDuration(longest) : t('kpi.none');
  $('kpiLongestSub').textContent = '';
  $('kpiMicro').textContent = String(blipsOf('').length);
  // all inputs switched off: no counter; the filter stays only while there are micro-silences from before in the log
  const micro = anyMicroOn();
  $('kpiMicroCard').classList.toggle('hidden', !micro);
  const keepFilter = micro || events.some((e) => e.kind === 'blip');
  $('filterMicro').classList.toggle('hidden', !keepFilter);
  if (!keepFilter && logFilter === 'blip') {
    logFilter = 'all';
    for (const x of document.querySelectorAll('[data-filter]')) x.classList.toggle('is-active', x.dataset.filter === 'all');
  }
}

async function refreshStats() {
  daily = await api.stats.daily(chartDays, chartInput || undefined);
  renderChart();
  renderKpis();
}

function inputName(i) {
  return i.name || (i.type === 'stream' ? hostOf(i.streamUrl) || t('set.in.newStream') : i.type === 'snmp' ? parseSnmpAddress(i.streamUrl)?.host || t('set.in.newSnmp') : i.deviceLabel || t('set.in.sound'));
}

function fillInputSelect(sel, current) {
  sel.replaceChildren(new Option(t('filter.allInputs'), ''));
  for (const i of settings.inputs) sel.appendChild(new Option(inputName(i), i.id));
  sel.value = settings.inputs.some((i) => i.id === current) ? current : '';
  return sel.value;
}

// ---- events (recent list and log) ---------------------------------------------------------------
const shortDuration = (ms) => (ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : formatDuration(ms));

function typeBadge(e) {
  if (e.kind === 'blip') return el('span', 'badge badge--blip', t('kind.blip'));
  if (e.kind === 'pause') return el('span', 'badge badge--pause', t('kind.pause'));
  return el('span', `badge ${e.kind === 'gap' ? 'badge--gap' : 'badge--dead'}`, t(`cause.${e.cause}`));
}

const LOG_LIMIT = 1000;

function noteOf(e) {
  const clock = (ts) => new Date(ts).toLocaleTimeString(localeFor(lang), { hour: '2-digit', minute: '2-digit', hour12: false });
  if (e.kind === 'gap') return t('log.gapNote');
  if (e.kind === 'blip') return [t(`cause.${e.cause}`), t('log.blipNote')].join(' · ');
  if (e.kind === 'pause') return e.end ? (e.expired ? t('log.pauseExpired') : t('log.pauseNote', { until: clock(e.end) })) : t('log.pauseNote', { until: clock(e.until) });
  return [e.interrupted ? t('log.interrupted') : '', e.pausedBy ? t('log.pausedBy') : '', e.scheduled ? t('log.scheduled') : ''].filter(Boolean).join(' · ');
}

function renderRecent() {
  const box = $('recent');
  box.replaceChildren();
  const rows = events.filter((e) => e.kind === 'dead-air' && (!chartInput || e.inputId === chartInput)).slice(0, 6);
  if (!rows.length) {
    box.appendChild(el('p', 'empty-msg', t('recent.none')));
    return;
  }
  const table = el('table');
  const body = el('tbody');
  for (const e of rows) {
    const tr = el('tr');
    tr.appendChild(el('td', '', formatDateTime(e.start, lang)));
    tr.appendChild(el('td', '', e.input || ''));
    tr.appendChild(el('td', 'mono', e.end ? formatDuration(e.end - e.start) : t('log.ongoing')));
    const c = el('td');
    c.appendChild(typeBadge(e));
    tr.appendChild(c);
    body.appendChild(tr);
  }
  table.appendChild(body);
  box.appendChild(table);
}

// events that belong to a moment when several inputs went down together (probable problem of the network or of this computer)
let commonIds = new Set();

function renderLog() {
  const box = $('logTable');
  box.replaceChildren();
  const all = events.filter((e) => (logFilter === 'all' || e.kind === logFilter) && (!logInput || e.inputId === logInput || (e.kind === 'gap' && !logInput)));
  if (!all.length) {
    box.appendChild(el('p', 'empty-msg', t('log.none')));
    return;
  }
  const rows = all.slice(0, LOG_LIMIT);
  const table = el('table');
  const head = el('tr');
  for (const k of ['start', 'end', 'dur', 'type', 'input', 'note']) head.appendChild(el('th', '', t(`log.col.${k}`)));
  const thead = el('thead');
  thead.appendChild(head);
  table.appendChild(thead);
  const body = el('tbody');
  for (const e of rows) {
    const tr = el('tr', e.kind === 'gap' ? 'is-gap' : e.kind === 'blip' ? 'is-blip' : '');
    tr.appendChild(el('td', '', formatDateTime(e.start, lang)));
    tr.appendChild(el('td', '', e.end ? formatDateTime(e.end, lang) : t('log.ongoing')));
    tr.appendChild(el('td', 'mono', e.end ? shortDuration(e.end - e.start) : formatDuration(Date.now() - e.start) + ' …'));
    const c = el('td');
    c.appendChild(typeBadge(e));
    tr.appendChild(c);
    tr.appendChild(el('td', '', e.input || ''));
    const note = el('td', '', noteOf(e));
    if (commonIds.has(e.id)) {
      const b = el('span', 'badge badge--common', t('log.common'));
      b.title = t('log.commonTip');
      note.append(note.textContent ? ' · ' : '', b);
    }
    tr.appendChild(note);
    body.appendChild(tr);
  }
  table.appendChild(body);
  box.appendChild(table);
  if (all.length > rows.length) box.appendChild(el('p', 'hint', t('log.limited', { n: LOG_LIMIT })));
}

async function refreshEvents() {
  events = await api.events.list();
  commonIds = findCommonProblems(events, { totalInputs: settings?.inputs.length || 0 }).eventIds;
  renderRecent();
  renderLog();
  refreshReport();
  renderKpis();
  renderTiles(); // the micro-silence counters
}

// ---- summary (availability per input, common problems) -----------------------------------------------------------------
let reportPeriod = 'thisMonth';

const pctText = (v) => (v === null ? '—' : `${v.toFixed(v >= 99.995 ? 0 : 2)}%`);

async function refreshReport() {
  const box = $('reportBox');
  if (!box || !settings) return;
  const r = await api.report.get(reportPeriod);
  const day = (ts) => new Date(ts).toLocaleDateString(localeFor(lang), { day: '2-digit', month: '2-digit', year: 'numeric' });
  $('reportRange').textContent = `${day(r.from)} – ${day(r.to)}`;
  box.replaceChildren();
  if (!r.rows.length) {
    box.appendChild(el('p', 'empty-msg', t('report.noInputs')));
  } else {
    const table = el('table');
    const head = el('tr');
    for (const k of ['input', 'avail', 'alarms', 'down', 'longest', 'micro', 'common']) head.appendChild(el('th', '', t(`report.col.${k}`)));
    const thead = el('thead');
    thead.appendChild(head);
    table.appendChild(thead);
    const body = el('tbody');
    for (const row of r.rows) {
      const tr = el('tr');
      tr.appendChild(el('td', '', row.input));
      const a = el('td', 'mono', pctText(row.availability));
      if (row.availability !== null && row.commonAlarms > 0) a.title = t('report.withoutCommon', { pct: pctText(row.availabilityWithoutCommon) });
      tr.appendChild(a);
      tr.appendChild(el('td', 'mono', String(row.alarms)));
      tr.appendChild(el('td', 'mono', row.downMs ? formatDuration(row.downMs) : '—'));
      tr.appendChild(el('td', 'mono', row.longestMs ? formatDuration(row.longestMs) : '—'));
      tr.appendChild(el('td', 'mono', String(row.micro)));
      tr.appendChild(el('td', 'mono', row.commonAlarms ? `${row.commonAlarms} (${pctText(row.availabilityWithoutCommon)})` : '—'));
      body.appendChild(tr);
    }
    table.appendChild(body);
    box.appendChild(table);
    box.appendChild(el('p', 'hint', t('report.note')));
  }
  const cbox = $('reportCommon');
  cbox.replaceChildren();
  if (r.common.length) {
    cbox.appendChild(el('h3', '', t('report.commonTitle', { n: r.common.length })));
    cbox.appendChild(el('p', 'hint', t('report.commonHint', { n: r.minInputs, s: Math.round(r.windowMs / 1000) })));
    const ul = el('ul', 'common__list');
    for (const g of r.common.slice(0, 50)) ul.appendChild(el('li', '', `${formatDateTime(g.start, lang)} · ${t('report.commonLine', { n: g.inputs.length })}: ${g.inputs.join(', ')}`));
    cbox.appendChild(ul);
    if (r.common.length > 50) cbox.appendChild(el('p', 'hint', t('log.limited', { n: 50 })));
  }
}

async function doExportReport() {
  const r = await api.report.export(reportPeriod);
  if (r.ok) {
    const n = $('logNotice');
    n.textContent = `${t('report.exported', { n: r.count })} ${r.file}`;
    n.classList.remove('hidden');
  }
}

async function doExport(format) {
  const r = await api.events.export(format);
  if (r.ok) {
    const n = $('logNotice');
    n.textContent = `${t('log.exported', { n: r.count })} ${r.file}`;
    n.classList.remove('hidden');
  }
}

// ---- settings form: inputs --------------------------------------------------------------------------
function setDirty(v) {
  dirty = v;
  const s = $('saveState');
  s.textContent = v ? t('set.unsaved') : '';
  s.classList.toggle('is-dirty', v);
}

const validUrl = (u) => /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u);

// Names of the devices as shown: two devices with the same name (two identical USB cards) get a number, in the
// order the system lists them, so they can be told apart. The real identity is always the device id.
function deviceNames() {
  const real = devices.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
  const total = new Map();
  for (const d of real) total.set(d.label, (total.get(d.label) || 0) + 1);
  const seen = new Map();
  const names = new Map();
  for (const d of real) {
    const base = d.label || d.deviceId.slice(0, 8);
    const n = (seen.get(d.label) || 0) + 1;
    seen.set(d.label, n);
    names.set(d.deviceId, total.get(d.label) > 1 ? `${base} (${n})` : base);
  }
  return names;
}
const optionName = (o) => o?.dataset.base || o?.textContent || '';

function fillDeviceSelect(sel, selectedId, selectedLabel) {
  const none = new Option(t('set.dev.default'), '');
  none.dataset.base = none.textContent;
  sel.replaceChildren(none);
  for (const [id, name] of deviceNames()) {
    const o = new Option(name, id);
    o.dataset.base = name;
    sel.appendChild(o);
  }
  if (selectedId && ![...sel.options].some((o) => o.value === selectedId)) {
    const o = new Option(selectedLabel || selectedId.slice(0, 8), selectedId);
    o.dataset.base = selectedLabel || selectedId.slice(0, 8);
    o.dataset.missing = '1'; // the saved device is not in the list: it is kept (never swapped for another card) and marked
    sel.appendChild(o);
  }
  sel.value = selectedId || '';
  markUsedDevices();
}

// In every device list, a device already chosen by another input (with the same pair of channels) is marked.
function markUsedDevices() {
  const picks = flowCards().filter((c) => c.dataset.type === 'device').map((card) => ({ card, id: card.querySelector('.in-device')?.value ?? '', pair: card.querySelector('.in-chan')?.value ?? '0' }));
  for (const { card, id, pair } of picks) {
    const sel = card.querySelector('.in-device');
    if (!sel) continue;
    for (const o of sel.options) {
      if (!o.dataset.base) continue;
      const other = picks.find((p) => p.card !== card && p.id === o.value && p.pair === pair);
      const gone = o.dataset.missing && devices.length > 0;
      o.textContent = gone ? `${o.dataset.base} · ${t('set.dev.missing')}` : other ? `${o.dataset.base} · ${t('set.dev.used', { name: inputTitle(other.card) })}` : o.dataset.base;
    }
  }
}

// The value of the channel selector of an input card: '0'-'3' = a pair, 'c1'-'c8' = one single channel.
const chanValue = (card) => String(card.querySelector('.in-chan')?.value ?? '0');

// The channel choices of a sound-card input show only the channels the device really has (a stereo device: 1–2, 1 and 2).
// The choice already saved stays in the list, so that a saved setting is never changed in silence. If the device cannot
// be asked, all the choices stay.
const channelCounts = new Map(); // deviceId -> number of channels (0 = unknown)
async function fitChannelChoices(card) {
  const sel = card.querySelector('.in-device');
  const chan = card.querySelector('.in-chan');
  if (!sel || !chan) return;
  const id = sel.value;
  if (!channelCounts.has(id)) {
    let n = 0;
    try { n = Number(await api.audio.channels(id)) || 0; } catch { n = 0; }
    if (n > 0) channelCounts.set(id, n);
    else return;
  }
  if (sel.value !== id) return; // the device was changed while we asked
  const have = channelCounts.get(id);
  for (const o of chan.options) {
    const single = o.value.startsWith('c');
    const last = single ? Number(o.value.slice(1)) : Number(o.value) * 2 + 2;
    const gone = last > have || (have < 2 && !single);
    o.hidden = gone && o.value !== chan.value;
    o.disabled = o.hidden;
  }
}

function labelled(key, control, cls = 'field') {
  const l = el('label', cls);
  l.append(tel('span', '', key), control);
  return l;
}

function numberInput(cls, min, max, value) {
  const n = el('input', `num ${cls}`);
  n.type = 'number';
  n.min = min;
  n.max = max;
  n.step = 1;
  n.inputMode = 'numeric';
  n.value = value;
  return n;
}

function inputTitle(card) {
  const name = card.querySelector('.in-name').value.trim();
  if (name) return name;
  if (card.dataset.type === 'stream') return hostOf(card.querySelector('.in-url').value) || t('set.in.newStream');
  if (card.dataset.type === 'snmp') return card.querySelector('.in-snmp-host').value.trim() || t('set.in.newSnmp');
  const sel = card.querySelector('.in-device');
  return sel.value ? optionName(sel.selectedOptions[0]) || t('set.in.sound') : t('set.in.sound');
}

function cardLogo(card) {
  return card._logo !== undefined ? card._logo : logos[card._logoId] || null;
}

function refreshCardLogo(card) {
  const data = cardLogo(card);
  const img = card.querySelector('.logo-box img');
  const small = card.querySelector('.input__logo');
  for (const i of [img, small]) {
    if (data) i.src = data;
    else i.removeAttribute('src');
  }
  markAlpha(img, data);
  markAlpha(small, data);
  img.classList.toggle('hidden', !data);
  small.classList.toggle('hidden', !data);
  card.querySelector('.in-logo-remove').disabled = !data;
}

// Deletes a logo of the library for good and takes it off every input that used it. The first click arms the button (it
// says what it will do, for four seconds), the second one deletes.
async function deleteLogo(btn, card) {
  const id = btn.dataset.del;
  if (!btn.classList.contains('is-armed')) {
    const users = [...settings.stations.filter((x) => x.logo === id).map((x) => x.name || t('station.unnamed')), ...settings.inputs.filter((i) => i.logo === id).map((i) => i.name || i.deviceLabel || hostOf(i.streamUrl))].filter(Boolean);
    btn.classList.add('is-armed');
    btn.textContent = t('set.logo.delSure', { n: users.length });
    btn.title = users.join(', ');
    setTimeout(() => { btn.classList.remove('is-armed'); btn.textContent = '×'; btn.title = t('set.logo.del'); }, 4000);
    return;
  }
  const r = await api.logos.delete(id);
  if (!r.ok) return;
  for (const c of document.querySelectorAll('#inputsList .input, #stationsList .input')) {
    if (c._logoId === id) { c._logoId = ''; refreshCardLogo(c); } // an unsaved form follows what was stored
  }
  logos = await api.logos.all();
  toggleLogoPicker(card); // closes
  toggleLogoPicker(card); // and opens again with what is left
}

// The logos already loaded, as small pictures to click. The title says which inputs use each one.
function toggleLogoPicker(card) {
  const box = card.querySelector('.logo-picker');
  if (!box.classList.contains('hidden')) return box.classList.add('hidden');
  box.replaceChildren(tel('p', 'hint', 'set.logo.pickTitle'));
  const ids = Object.keys(logos);
  if (!ids.length) box.append(tel('p', 'hint', 'set.logo.pickNone'));
  const grid = el('div', 'logo-picker__grid');
  for (const id of ids) {
    const users = [...settings.stations.filter((x) => x.logo === id).map((x) => x.name || t('station.unnamed')), ...settings.inputs.filter((i) => i.logo === id).map((i) => i.name || i.deviceLabel || hostOf(i.streamUrl))].filter(Boolean);
    const b = el('button', 'logo-pick');
    b.type = 'button';
    b.dataset.logo = id;
    b.title = users.join(', ');
    const img = el('img');
    img.alt = users[0] || '';
    img.src = logos[id];
    markAlpha(img, logos[id]);
    b.append(img);
    if (id === card._logoId) b.classList.add('is-current');
    const del = el('span', 'logo-pick__del');
    del.dataset.del = id;
    del.setAttribute('role', 'button');
    del.title = t('set.logo.del');
    del.textContent = '×';
    b.append(del);
    grid.append(b);
  }
  box.append(grid);
  box.classList.remove('hidden');
}

// Shrinks a picture chosen by the user to at most 256 px and returns it as a PNG data URL.
function logoFromFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/') || file.size > 5 * 1024 * 1024) return reject(new Error('bad-logo'));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('bad-logo'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('bad-logo'));
      img.onload = () => {
        const vector = file.type === 'image/svg+xml';
        const w = img.naturalWidth || 256;
        const h = img.naturalHeight || 256;
        const scale = vector ? 256 / Math.max(w, h) : Math.min(1, 256 / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        canvas.getContext('2d').drawImage(img, 0, 0, cw, ch);
        resolve(canvas.toDataURL('image/png'));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---- per-input options: yellow delay, frozen audio, monitoring hours -------------------------------------------------------
const WEEK = [1, 2, 3, 4, 5, 6, 0]; // Monday first
const dayName = (d) => new Date(2026, 9, 18 + d).toLocaleDateString(localeFor(lang), { weekday: 'short' });

function decimalInput(cls, min, max, step, value) {
  const n = numberInput(cls, min, max, value);
  n.step = step;
  n.inputMode = 'decimal';
  return n;
}

function buildRule(rule) {
  const row = el('div', 'rule');
  const days = el('span', 'rule__days');
  for (const d of WEEK) {
    const l = el('label', 'daychip');
    const c = el('input', 'rule-day');
    c.type = 'checkbox';
    c.value = d;
    c.checked = rule.days.includes(d);
    l.append(c, el('span', '', dayName(d)));
    days.appendChild(l);
  }
  const from = el('input', 'rule-from');
  from.type = 'time';
  from.value = rule.from;
  from.required = true;
  const to = el('input', 'rule-to');
  to.type = 'time';
  to.value = rule.to;
  to.required = true;
  const mode = el('select', 'rule-mode');
  for (const m of ['off', 'custom']) {
    const o = new Option(t(`sched.mode.${m}`), m);
    o.dataset.i18n = `sched.mode.${m}`;
    mode.appendChild(o);
  }
  mode.value = rule.mode;
  const thr = numberInput('rule-thr', -90, -10, rule.thresholdDb);
  const min = numberInput('rule-min', 1, 3600, rule.minSilenceSec);
  const custom = el('span', 'rule__custom');
  custom.append(tel('span', '', 'sched.thr'), thr, tel('span', '', 'sched.min'), min);
  custom.classList.toggle('hidden', rule.mode !== 'custom');
  const rm = tel('button', 'btn btn--small btn--ghost rule-remove', 'sched.remove');
  rm.type = 'button';
  const when = el('span', 'rule__when');
  when.append(tel('span', '', 'sched.from'), from, tel('span', '', 'sched.to'), to, mode);
  row.append(days, when, custom, rm);
  return row;
}

function buildAdvanced(inp) {
  const box = el('details', 'input__adv');
  box.appendChild(tel('summary', '', 'adv.title'));
  const body = el('div', 'adv__body');

  // yellow delay
  const yellow = decimalInput('in-yellow', 0, 60, 0.5, inp.yellowDelaySec ?? 2);
  const yRow = el('div', 'row');
  yRow.append(yellow, tel('span', 'hint', 'adv.sec'));
  const yField = el('div', 'field');
  yField.append(tel('span', '', 'adv.yellow'), yRow, tel('p', 'hint', 'adv.yellow.hint'));

  // frozen audio
  const fOn = el('input', 'in-frozen-on');
  fOn.type = 'checkbox';
  fOn.checked = (inp.frozenSec || 0) > 0;
  const fLabel = el('label', 'check');
  fLabel.append(fOn, tel('span', '', 'adv.frozen'));
  const fSec = numberInput('in-frozen-sec', 10, 3600, inp.frozenSec > 0 ? inp.frozenSec : 60);
  const fTol = decimalInput('in-frozen-tol', 0.1, 6, 0.1, inp.frozenToleranceDb ?? 1);
  const fRow = el('div', 'row adv__frozen');
  fRow.append(tel('span', '', 'adv.frozen.for'), fSec, tel('span', 'hint', 'adv.sec'), tel('span', '', 'adv.frozen.tol'), fTol, tel('span', 'hint', 'adv.db'));
  fRow.classList.toggle('hidden', !fOn.checked);
  const fField = el('div', 'field');
  fField.append(fLabel, fRow, tel('p', 'hint', 'adv.frozen.hint'));

  // monitoring hours
  const sch = inp.schedule || { enabled: false, rules: [] };
  const sOn = el('input', 'in-sched-on');
  sOn.type = 'checkbox';
  sOn.checked = !!sch.enabled;
  const sLabel = el('label', 'check');
  sLabel.append(sOn, tel('span', '', 'sched.title'));
  const rules = el('div', 'rules');
  for (const r of sch.rules) rules.appendChild(buildRule(r));
  const add = tel('button', 'btn btn--small in-rule-add', 'sched.add');
  add.type = 'button';
  const sBox = el('div', 'sched__box');
  sBox.append(rules, add);
  sBox.classList.toggle('hidden', !sOn.checked);
  const sField = el('div', 'field');
  sField.append(sLabel, sBox, tel('p', 'hint', 'sched.hint'));

  // micro-silences in the log
  const mSel = el('select', 'in-micro');
  for (const m of ['default', 'on', 'off']) {
    const o = new Option(t(`adv.micro.${m}`), m);
    o.dataset.i18n = `adv.micro.${m}`;
    mSel.appendChild(o);
  }
  mSel.value = inp.microSilences || 'default';
  const mField = el('div', 'field');
  mField.append(tel('span', '', 'adv.micro'), mSel, tel('p', 'hint', 'adv.micro.hint'));

  // now playing (streams only): the song title the server sends, shown on the tile
  const npOn = el('input', 'in-np');
  npOn.type = 'checkbox';
  npOn.checked = inp.nowPlaying === true;
  const npLabel = el('label', 'check');
  npLabel.append(npOn, tel('span', '', 'adv.np'));
  const npField = el('div', 'field in-np-field');
  npField.append(npLabel, tel('p', 'hint', 'adv.np.hint'));
  npField.classList.toggle('hidden', inp.type !== 'stream');

  for (const f of [yField, mField, npField, fField]) f.classList.add('audio-only'); // nothing of these for a device: only the monitoring hours remain
  body.append(yField, mField, npField, fField, sField);
  box.appendChild(body);
  return box;
}

function readSchedule(card) {
  return {
    enabled: card.querySelector('.in-sched-on').checked,
    rules: [...card.querySelectorAll('.rule')].map((r) => ({
      days: [...r.querySelectorAll('.rule-day:checked')].map((c) => Number(c.value)),
      from: r.querySelector('.rule-from').value,
      to: r.querySelector('.rule-to').value,
      mode: r.querySelector('.rule-mode').value,
      thresholdDb: Number(r.querySelector('.rule-thr').value),
      minSilenceSec: Number(r.querySelector('.rule-min').value)
    }))
  };
}

// The logo of an input or of a station: the picture, "Choose image…", "Use a logo already loaded…" and "Remove logo".
// card._logoId is the logo of the library it uses ('' = none); card._logo a new picture (a PNG data URL) stored on save.
function buildLogoField() {
  const logoImg = el('img');
  logoImg.alt = '';
  const logoBox = el('div', 'logo-box');
  logoBox.appendChild(logoImg);
  const choose = tel('button', 'btn btn--small in-logo-choose', 'set.logo.choose');
  choose.type = 'button';
  const dropLogo = tel('button', 'btn btn--small btn--ghost in-logo-remove', 'set.logo.remove');
  dropLogo.type = 'button';
  const file = el('input', 'in-logo-file hidden');
  file.type = 'file';
  file.accept = 'image/*';
  const pick = tel('button', 'btn btn--small btn--ghost in-logo-pick', 'set.logo.pick');
  pick.type = 'button';
  const logoRow = el('div', 'logo-field');
  logoRow.append(logoBox, choose, pick, dropLogo, file);
  const logoField = el('div', 'field');
  logoField.append(tel('span', '', 'set.logo.label'), logoRow, tel('p', 'hint', 'set.logo.hint'), tel('p', 'warn hidden in-logo-bad', 'set.logo.bad'));
  logoField.append(el('div', 'logo-picker hidden')); // the logos already loaded: one click gives this card the same logo
  return logoField;
}

function buildInputCard(inp, open) {
  const card = el('details', 'input');
  card.dataset.id = inp.id;
  card.dataset.type = inp.type;
  card.classList.toggle('input--snmp', inp.type === 'snmp');
  card._logoId = inp.logo || ''; // the logo of the library this input uses ('' = none); a new picture is added on save (card._logo)
  card.open = open;
  const summary = el('summary');
  const title = el('span', 'input__title');
  const sumLogo = el('img', 'input__logo hidden');
  sumLogo.alt = '';
  const move = el('span', 'input__move');
  for (const [cls, glyph, key] of [['in-up', '▲', 'set.in.up'], ['in-down', '▼', 'set.in.down']]) {
    const b = el('button', `btn btn--small ${cls}`, glyph);
    b.type = 'button';
    b.title = t(key);
    b.setAttribute('aria-label', t(key));
    move.appendChild(b);
  }
  const grip = el('span', 'input__grip', '⠿'); // drag a stream onto a station, or out of it
  grip.draggable = true;
  grip.title = t('set.in.drag');
  const live = el('span', 'input__live');
  live.dataset.live = inp.id;
  live.title = t('set.live.tip');
  summary.append(grip, sumLogo, title, live, tel('span', 'input__kind', inp.type === 'device' ? 'tile.device' : inp.type === 'snmp' ? 'tile.snmp' : 'tile.stream'), move);
  const body = el('div', 'input__body');

  const enabled = el('input', 'in-enabled');
  enabled.type = 'checkbox';
  enabled.checked = inp.enabled;
  const enabledLabel = el('label', 'check');
  enabledLabel.append(enabled, tel('span', '', 'set.in.enabled'));

  const name = el('input', 'in-name');
  name.type = 'text';
  name.value = inp.name;
  name.maxLength = 60;
  name.spellcheck = false;

  const stSel = el('select', 'in-station');
  stSel.append(new Option(t('set.in.stationNone'), ''));
  for (const st of stationChoices()) stSel.append(new Option(st.name || t('station.unnamed'), st.id));
  stSel.value = inp.stationId || '';
  if (stSel.value !== (inp.stationId || '')) stSel.value = '';
  name.placeholder = t('set.in.nameHint');
  // what the input says when it fails: everything (as always), nothing outside the window (without alerts), or only AUDIO YES / NO
  const alertsSel = el('select', 'in-alerts');
  for (const [v, key] of [['on', 'set.in.alerts.on'], ['off', 'set.in.alerts.off'], ['indicator', 'set.in.alerts.indicator']]) if (v !== 'indicator' || inp.type !== 'snmp') alertsSel.append(new Option(t(key), v));
  alertsSel.value = inp.alerts || 'on';
  const countsBox = el('input', 'in-ind-counts');
  countsBox.type = 'checkbox';
  countsBox.checked = !!inp.indicatorCounts;
  const countsLabel = el('label', 'check in-ind-counts-row');
  countsLabel.append(countsBox, tel('span', '', 'set.in.alerts.counts'));
  countsLabel.classList.toggle('hidden', alertsSel.value !== 'indicator');
  body.append(enabledLabel, labelled('set.in.name', name), labelled('set.in.station', stSel), labelled('set.in.alerts', alertsSel), tel('p', 'hint', 'set.in.alerts.hint'), countsLabel);

  body.appendChild(buildLogoField());

  if (inp.type === 'snmp') {
    const addr = parseSnmpAddress(inp.streamUrl) || { host: '', port: SNMP_PORT, community: '' };
    const preset = el('select', 'in-snmp-preset');
    for (const [v, key] of [['custom', 'set.snmp.preset.custom'], ['deva', 'set.snmp.preset.deva']]) {
      const o = new Option(t(key), v);
      o.dataset.i18n = key;
      preset.appendChild(o);
    }
    preset.value = inp.snmpOid === DEVA_OID ? 'deva' : 'custom';
    const host = el('input', 'in-snmp-host');
    host.type = 'text';
    host.value = addr.host;
    host.spellcheck = false;
    host.placeholder = '192.168.1.50';
    const port = numberInput('in-snmp-port', 1, 65535, addr.port);
    const hostRow = el('span', 'row');
    hostRow.append(host, tel('span', 'hint', 'set.snmp.port'), port);
    const comm = el('input', 'in-snmp-community');
    comm.type = 'password';
    comm.value = addr.community;
    comm.spellcheck = false;
    comm.autocomplete = 'off';
    const oid = el('input', 'in-snmp-oid');
    oid.type = 'text';
    oid.value = inp.snmpOid || '';
    oid.spellcheck = false;
    oid.placeholder = DEVA_OID;
    const normal = el('input', 'in-snmp-normal');
    normal.type = 'text';
    normal.value = inp.snmpNormal || '1';
    normal.spellcheck = false;
    const labels = el('input', 'in-snmp-labels');
    labels.type = 'text';
    labels.value = inp.snmpLabels || '';
    labels.spellcheck = false;
    labels.placeholder = DEVA_LABELS;
    const poll = numberInput('in-snmp-poll', 1, 600, inp.snmpPollSec || 5);
    const pollRow = el('span', 'row');
    pollRow.append(poll, tel('span', 'hint', 'adv.sec'));
    const devaHint = tel('p', 'hint in-snmp-devahint', 'set.snmp.hint.deva');
    devaHint.classList.toggle('hidden', preset.value !== 'deva');
    body.append(labelled('set.snmp.preset', preset), labelled('set.snmp.host', hostRow), labelled('set.snmp.community', comm), labelled('set.snmp.oid', oid), labelled('set.snmp.normal', normal), labelled('set.snmp.labels', labels), tel('p', 'hint', 'set.snmp.labels.hint'), devaHint, labelled('set.snmp.poll', pollRow), tel('p', 'hint', 'set.snmp.hint'), tel('p', 'warn hidden in-bad', 'set.snmp.bad'));
    addEye(comm);
  } else if (inp.type === 'stream') {
    const url = el('input', 'in-url');
    url.type = 'url';
    url.value = inp.streamUrl;
    url.spellcheck = false;
    url.placeholder = 'https://stream.example.org/live.mp3';
    const urlLabel = labelled('set.url.label', url);
    body.append(urlLabel, tel('p', 'hint', 'set.url.hint'), tel('p', 'warn hidden in-bad', 'set.url.bad'));
    card._urlLabel = urlLabel;
  } else {
    const sel = el('select', 'in-device');
    fillDeviceSelect(sel, inp.deviceId, inp.deviceLabel);
    const refresh = tel('button', 'btn btn--small in-refresh', 'set.dev.refresh');
    refresh.type = 'button';
    const row = el('span', 'row');
    row.append(sel, refresh);
    const chan = el('select', 'in-chan');
    [0, 1, 2, 3, 4, 5, 6, 7].forEach((p) => {
      const o = new Option(t(`set.chan.p${p}`), String(p));
      o.dataset.i18n = `set.chan.p${p}`;
      chan.appendChild(o);
    });
    for (let c = 1; c <= 16; c++) {
      const o = new Option(t('set.chan.single', { n: c }), 'c' + c);
      o.dataset.i18n = 'set.chan.single';
      o.dataset.n = String(c);
      chan.appendChild(o);
    }
    chan.value = inp.channelMono ? 'c' + inp.channelMono : String(inp.channelPair || 0);
    body.append(labelled('set.dev.label', row), tel('p', 'hint', 'set.dev.hint'), labelled('set.chan.label', chan), tel('p', 'hint', 'set.chan.hint'));
    setTimeout(() => fitChannelChoices(card), 0); // the card is in the page only after this function returns
  }

  const range = el('input', 'in-thr-range');
  range.type = 'range';
  range.min = -90;
  range.max = -10;
  range.step = 1;
  range.value = inp.thresholdDb;
  range.setAttribute('aria-label', t('set.det.threshold'));
  const thr = numberInput('in-thr', -90, -10, inp.thresholdDb);
  const thrRow = el('div', 'row');
  thrRow.append(range, thr);
  const thrField = el('div', 'field');
  thrField.append(tel('span', '', 'set.det.threshold'), thrRow);
  thrField.classList.add('audio-only'); // a device has no level

  const min = numberInput('in-min', 1, 3600, inp.minSilenceSec);
  const chips = el('span', 'chips');
  for (const [sec, label] of [[10, '10 s'], [30, '30 s'], [60, '60 s'], [300, '5 min']]) {
    const c = el('button', 'chip', label);
    c.type = 'button';
    c.dataset.sec = sec;
    chips.appendChild(c);
  }
  const minRow = el('div', 'row');
  minRow.append(min, chips);
  const minField = el('div', 'field');
  minField.append(tel('span', '', 'set.det.min'), minRow);
  const cols = el('div', 'cols');
  cols.append(thrField, minField);
  body.appendChild(cols);
  body.appendChild(buildAdvanced(inp));

  const remove = tel('button', 'btn btn--small btn--danger in-remove', 'set.in.remove');
  remove.type = 'button';
  const foot = el('div', 'input__foot');
  const unst = tel('button', 'btn btn--small btn--ghost in-unstation hidden', 'set.in.unstation');
  unst.type = 'button';
  foot.append(unst, remove);
  body.appendChild(foot);
  card.append(summary, body);
  title.textContent = inputTitle(card);
  refreshCardLogo(card);
  if (card._urlLabel) syncUrlEye(card);
  return card;
}

// An address that carries "user:password@" starts masked and has an eye; one without credentials stays plain.
function syncUrlEye(card) {
  const url = card.querySelector('.in-url');
  const has = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url.value);
  const first = !url.parentElement.classList.contains('pw');
  if (has && first) {
    addEye(url, { url: true });
    url.classList.add('is-masked');
  }
}

function updateInputsFooter() {
  markUsedDevices();
  const cards = flowCards();
  $('addStream').disabled = cards.length >= MAX_INPUTS;
  $('addDevice').disabled = cards.length >= MAX_INPUTS;
  $('addSnmp').disabled = cards.length >= MAX_INPUTS;
  $('inputsMax').textContent = t('set.inputs.max', { n: MAX_INPUTS });
  $('inputsEmpty').classList.toggle('hidden', cards.length > 0);
  for (const c of cards) { // up and down move a card inside its own list (a station or the free ones)
    const mates = [...c.parentElement.children].filter((x) => x.classList.contains('input'));
    c.querySelector('.in-up').disabled = mates[0] === c;
    c.querySelector('.in-down').disabled = mates[mates.length - 1] === c;
    c.querySelector('.in-unstation').classList.toggle('hidden', !ownerOf(c));
  }
  $('freeDrop').classList.toggle('hidden', !document.querySelector('#stationsList .station-card'));
}


// ---- stations (Settings → Inputs): a station has a name, a logo and a colour; its streams are inside its card ------------------
// The cards of the streams and sound cards in the form: the ones inside a station first, then the free ones (the order they are saved in).
function flowCards() {
  return [...document.querySelectorAll('#stationsList .st-streams > .input, #inputsList > .input')];
}
// The station a stream card is in ('' = free).
const ownerOf = (card) => card.parentElement?.closest('.station-card')?.dataset.id || '';

// Puts a stream card into a station (or, with '', takes it out): the card really moves, so it is seen where it is.
function moveCardTo(card, stationId) {
  const station = stationId ? document.querySelector(`#stationsList .station-card[data-id="${CSS.escape(stationId)}"]`) : null;
  const target = station ? station.querySelector('.st-streams') : $('inputsList');
  if (!target || card.parentElement === target) return;
  target.appendChild(card);
  if (station) station.open = true;
  updateInputsFooter();
  refreshStationCards();
  setDirty(true);
}

// The stations of the form, as they are now (also the ones not saved yet).
function stationChoices() {
  return [...document.querySelectorAll('#stationsList .station-card')].map((c) => ({ id: c.dataset.id, name: c.querySelector('.st-name').value.trim() }));
}

// The colour of a station: a row of swatches (the palette); the station and its streams are drawn with it.
function buildColorField(current) {
  const row = el('div', 'st-colors');
  for (const c of PALETTE) {
    const b = el('button', 'st-swatch');
    b.type = 'button';
    b.dataset.color = c;
    b.style.background = c;
    b.title = c;
    b.setAttribute('aria-label', c);
    b.classList.toggle('is-on', c === current);
    row.appendChild(b);
  }
  return labelled('set.station.color', row);
}

function buildStationCard(st, open) {
  const card = el('details', 'input station-card');
  card.dataset.id = st.id;
  card.open = open;
  card._logoId = st.logo || '';
  const summary = el('summary');
  const count = el('span', 'input__kind st-count');
  const sumLogo = el('img', 'input__logo hidden');
  sumLogo.alt = '';
  summary.append(sumLogo, el('span', 'input__title', st.name || t('station.unnamed')), tel('span', 'input__kind', 'station.kind'), count);
  const body = el('div', 'input__body');
  const name = el('input', 'st-name');
  name.type = 'text';
  name.value = st.name;
  name.maxLength = 60;
  name.spellcheck = false;
  const featured = el('select', 'st-featured');
  const members = tel('p', 'hint st-members', 'set.station.noMembers');
  const streams = el('div', 'st-streams'); // the streams of this station: their own cards, here
  const color = buildColorField(st.color);
  const add = tel('button', 'btn btn--small st-add', 'set.station.addStream');
  add.type = 'button';
  const del = tel('button', 'btn btn--small btn--ghost st-del', 'set.station.delete');
  del.type = 'button';
  const attach = el('select', 'st-attach'); // a stream that is already set up, moved into this station
  const row = el('div', 'row');
  row.append(add, del);
  body.append(labelled('set.station.name', name), buildLogoField(), color, labelled('set.station.featured', featured), tel('p', 'hint', 'set.station.featuredHint'), members, streams, labelled('set.station.attach', attach), row);
  card._featured = st.featured || '';
  card._color = st.color || '';
  card.append(summary, body);
  refreshCardLogo(card);
  return card;
}

function renderStationsList() {
  const list = $('stationsList');
  list.replaceChildren();
  (settings.stations || []).forEach((st) => list.appendChild(buildStationCard(st, false)));
  $('stationsEmpty').classList.toggle('hidden', (settings.stations || []).length > 0);
}

function addStation() {
  const used = new Set([...document.querySelectorAll('#stationsList .station-card')].map((c) => c._color));
  const card = buildStationCard({ id: uuid(), name: '', logo: '', featured: '', color: PALETTE.find((c) => !used.has(c)) || PALETTE[used.size % PALETTE.length] }, true);
  $('stationsList').appendChild(card);
  $('stationsEmpty').classList.add('hidden');
  refreshStationCards();
  refreshCardLogo(card);
  setDirty(true);
  card.querySelector('.st-name').focus();
}

function readStations() {
  return [...document.querySelectorAll('#stationsList .station-card')].map((card) => ({
    id: card.dataset.id,
    name: card.querySelector('.st-name').value.trim(),
    logo: card._logoId || '',
    featured: card.querySelector('.st-featured').value,
    color: card._color || ''
  }));
}

// The names, the choices and the streams that depend on one another follow what is in the form now: a station renamed,
// a stream that chooses another station, a stream added or removed.
function refreshStationCards() {
  const choices = stationChoices();
  const inputCards = flowCards();
  for (const c of inputCards) { // the menu "Station" of each stream says where the card is
    const sel = c.querySelector('.in-station');
    sel.replaceChildren(new Option(t('set.in.stationNone'), ''));
    for (const st of choices) sel.append(new Option(st.name || t('station.unnamed'), st.id));
    sel.value = ownerOf(c);
  }
  for (const card of document.querySelectorAll('#stationsList .station-card')) {
    const mine = inputCards.filter((c) => ownerOf(c) === card.dataset.id);
    const feat = card.querySelector('.st-featured');
    const want = feat.value || card._featured || '';
    feat.replaceChildren(new Option(t('set.station.featuredFirst'), ''));
    for (const c of mine) feat.append(new Option(inputTitle(c), c.dataset.id));
    feat.value = mine.some((c) => c.dataset.id === want) ? want : '';
    // the streams already set up that are not in this station (the ones of another station say which)
    const att = card.querySelector('.st-attach');
    att.replaceChildren(new Option(t('set.station.attachPick'), ''));
    for (const c of inputCards) {
      const cur = ownerOf(c);
      if (cur === card.dataset.id) continue;
      const other = cur && choices.find((x) => x.id === cur);
      att.append(new Option(other ? `${inputTitle(c)} (${other.name || t('station.unnamed')})` : inputTitle(c), c.dataset.id));
    }
    card.querySelector('.st-members').classList.toggle('hidden', mine.length > 0); // "no stream yet": the streams themselves are in the card
    card.querySelector('.st-count').textContent = String(mine.length);
    card.querySelector('.input__title').textContent = card.querySelector('.st-name').value.trim() || t('station.unnamed');
  }
}

function renderInputsList() {
  const list = $('inputsList');
  list.replaceChildren();
  for (const box of document.querySelectorAll('#stationsList .st-streams')) box.replaceChildren();
  for (const inp of settings.inputs) {
    const card = buildInputCard(inp, settings.inputs.length <= 2);
    const home = inp.stationId ? document.querySelector(`#stationsList .station-card[data-id="${CSS.escape(inp.stationId)}"] .st-streams`) : null;
    (home || list).appendChild(card);
  }
  refreshStationCards();
  updateInputsFooter();
}

function addInput(type, extra = {}) {
  const base = { id: uuid(), name: '', type, deviceId: '', deviceLabel: '', logo: '', channelPair: 0, channelMono: 0, streamUrl: '', snmpOid: '', snmpNormal: '1', snmpLabels: '', snmpPollSec: 5, thresholdDb: -50, minSilenceSec: type === 'snmp' ? 10 : 30, yellowDelaySec: 2, frozenSec: 0, frozenToleranceDb: 1, microSilences: 'default', nowPlaying: false, schedule: { enabled: false, rules: [] }, enabled: true };
  const card = buildInputCard({ ...base, ...extra }, true);
  const home = extra.stationId ? document.querySelector(`#stationsList .station-card[data-id="${CSS.escape(extra.stationId)}"] .st-streams`) : null;
  (home || $('inputsList')).appendChild(card);
  if (home) home.closest('.station-card').open = true;
  updateInputsFooter();
  refreshStationCards();
  setDirty(true);
  card.querySelector(type === 'stream' ? '.in-url' : type === 'snmp' ? '.in-snmp-host' : '.in-name').focus();
}

function readInputs() {
  return flowCards().map((card) => {
    const type = card.dataset.type;
    const sel = card.querySelector('.in-device');
    const deviceId = sel ? sel.value : '';
    return {
      id: card.dataset.id,
      type,
      name: card.querySelector('.in-name').value.trim(),
      enabled: card.querySelector('.in-enabled').checked,
      streamUrl: type === 'stream' ? card.querySelector('.in-url').value.trim() : type === 'snmp' ? buildSnmpAddress({ host: card.querySelector('.in-snmp-host').value.trim(), port: Number(card.querySelector('.in-snmp-port').value) || SNMP_PORT, community: card.querySelector('.in-snmp-community').value }) : '',
      ...(type === 'snmp' ? { snmpOid: card.querySelector('.in-snmp-oid').value.trim(), snmpNormal: card.querySelector('.in-snmp-normal').value.trim(), snmpLabels: formatLabels(card.querySelector('.in-snmp-labels').value), snmpPollSec: Number(card.querySelector('.in-snmp-poll').value) || 5 } : {}),
      deviceId,
      deviceLabel: deviceId ? optionName(sel.selectedOptions[0]) : '',
      logo: card._logoId || '',
      stationId: ownerOf(card),
      alerts: card.querySelector('.in-alerts').value,
      indicatorCounts: card.querySelector('.in-alerts').value === 'indicator' && card.querySelector('.in-ind-counts').checked,
      channelPair: type === 'device' ? (chanValue(card).startsWith('c') ? 0 : Number(chanValue(card)) || 0) : 0,
      channelMono: type === 'device' && chanValue(card).startsWith('c') ? Number(chanValue(card).slice(1)) || 0 : 0,
      thresholdDb: Number(card.querySelector('.in-thr').value),
      minSilenceSec: Number(card.querySelector('.in-min').value),
      yellowDelaySec: Number(card.querySelector('.in-yellow').value) || 0,
      frozenSec: card.querySelector('.in-frozen-on').checked ? Number(card.querySelector('.in-frozen-sec').value) || 60 : 0,
      frozenToleranceDb: Number(card.querySelector('.in-frozen-tol').value) || 1,
      microSilences: card.querySelector('.in-micro').value,
      nowPlaying: type === 'stream' && card.querySelector('.in-np').checked,
      schedule: readSchedule(card)
    };
  });
}

function onInputsEvent(e) {
  if (e.target.classList?.contains('in-device')) { // another device: its own channels, and the choice goes back to the first pair
    const card = e.target.closest('.input');
    const chan = card?.querySelector('.in-chan');
    if (chan) { for (const o of chan.options) { o.hidden = false; o.disabled = false; } chan.value = '0'; }
    if (card) fitChannelChoices(card);
  }
  if (e.target.closest('#inputsList, #stationsList')) setTimeout(markUsedDevices, 0); // a device, a pair or a name changed: refresh the "already used" marks
  const card = e.target.closest?.('.input');
  if (!card) return;
  if (card.classList.contains('station-card')) return stationEvent(e, card);
  const tg = e.target;
  if (tg.classList.contains('in-url') && tg.classList.contains('is-invalid') && validUrl(tg.value.trim())) {
    markInvalid(tg, false);
    card.classList.remove('has-error');
    card.querySelector('.in-bad')?.classList.add('hidden');
  }
  if (tg.classList.contains('in-snmp-preset')) { // the DEVA DB8000: its OID and its usual normal value are filled in
    if (tg.value === 'deva') {
      card.querySelector('.in-snmp-oid').value = DEVA_OID;
      card.querySelector('.in-snmp-normal').value = '1';
      card.querySelector('.in-snmp-labels').value = DEVA_LABELS;
    }
    card.querySelector('.in-snmp-devahint').classList.toggle('hidden', tg.value !== 'deva');
  }
  if (tg.classList.contains('in-frozen-on')) card.querySelector('.adv__frozen').classList.toggle('hidden', !tg.checked);
  if (tg.classList.contains('in-sched-on')) card.querySelector('.sched__box').classList.toggle('hidden', !tg.checked);
  if (tg.classList.contains('rule-mode')) tg.closest('.rule').querySelector('.rule__custom').classList.toggle('hidden', tg.value !== 'custom');
  if (tg.classList.contains('in-thr-range')) card.querySelector('.in-thr').value = tg.value;
  if (tg.classList.contains('in-thr')) card.querySelector('.in-thr-range').value = clamp(Number(tg.value) || -50, -90, -10);
  card.querySelector('.input__title').textContent = inputTitle(card);
  logoFileEvent(tg, card);
  if (tg.classList.contains('in-alerts')) card.querySelector('.in-ind-counts-row').classList.toggle('hidden', tg.value !== 'indicator');
  if (tg.classList.contains('in-station')) moveCardTo(card, tg.value); // the card goes into the station
  else if (['in-name', 'in-url', 'in-device'].some((c) => tg.classList.contains(c))) refreshStationCards(); // the station cards list their streams
}

// A picture chosen with "Choose image…" (an input or a station): shrunk, shown, stored on save.
function logoFileEvent(tg, card) {
  if (!tg.classList.contains('in-logo-file') || !tg.files[0]) return;
  const bad = card.querySelector('.in-logo-bad');
  logoFromFile(tg.files[0]).then(
    (data) => {
      card._logo = data;
      bad.classList.add('hidden');
      refreshCardLogo(card);
      setDirty(true);
    },
    () => bad.classList.remove('hidden')
  );
  tg.value = '';
}

// The buttons of the logo field (an input or a station). True if the click was one of them.
function logoClick(tg, card) {
  if (tg.classList.contains('in-logo-choose')) {
    card.querySelector('.in-logo-file').click();
  } else if (tg.classList.contains('in-logo-remove')) {
    card._logo = undefined;
    card._logoId = '';
    refreshCardLogo(card);
    card.querySelector('.logo-picker').classList.add('hidden');
    setDirty(true);
  } else if (tg.classList.contains('in-logo-pick')) {
    toggleLogoPicker(card);
  } else if (tg.classList.contains('logo-pick__del')) {
    deleteLogo(tg, card);
  } else if (tg.closest('.logo-pick')) {
    card._logo = undefined;
    card._logoId = tg.closest('.logo-pick').dataset.logo;
    refreshCardLogo(card);
    card.querySelector('.logo-picker').classList.add('hidden');
    setDirty(true);
  } else {
    return false;
  }
  return true;
}

// Events in a station card: a name typed (the other cards list the station by it), the stream it shows, a picture chosen.
function stationEvent(e, card) {
  const tg = e.target;
  if (tg.classList.contains('st-featured')) card._featured = tg.value;
  if (tg.classList.contains('st-name')) refreshStationCards();
  if (tg.classList.contains('st-attach') && tg.value) { // an existing stream goes into this station
    const moving = flowCards().find((c) => c.dataset.id === tg.value);
    if (moving) moveCardTo(moving, card.dataset.id);
    return;
  }
  logoFileEvent(tg, card);
}

// Drag a stream by its grip onto a station (it goes into it) or onto the free streams (it comes out). The same can be done with the
// menu "Station" of the stream and the buttons, for who does not drag.
function wireDragAndDrop() {
  let dragCard = null;
  const zoneOf = (target) => {
    const st = target.closest?.('.station-card');
    if (st) return { el: st, id: st.dataset.id };
    const free = target.closest?.('#freeZone');
    return free ? { el: free, id: '' } : null;
  };
  const clear = () => document.querySelectorAll('.is-drop').forEach((x) => x.classList.remove('is-drop'));
  const root = $('inputsCard');
  root.addEventListener('dragstart', (e) => {
    const grip = e.target.closest?.('.input__grip');
    if (!grip) return;
    dragCard = grip.closest('.input');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragCard.dataset.id);
    dragCard.classList.add('is-dragging');
    root.classList.add('is-dragging-card');
  });
  root.addEventListener('dragend', () => {
    dragCard?.classList.remove('is-dragging');
    root.classList.remove('is-dragging-card');
    dragCard = null;
    clear();
  });
  root.addEventListener('dragover', (e) => {
    if (!dragCard) return;
    const z = zoneOf(e.target);
    clear();
    if (!z) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    z.el.classList.add('is-drop');
  });
  root.addEventListener('drop', (e) => {
    if (!dragCard) return;
    const z = zoneOf(e.target);
    e.preventDefault();
    const card = dragCard;
    clear();
    if (z) moveCardTo(card, z.id);
  });
}

function onInputsClick(e) {
  const card = e.target.closest?.('.input');
  if (!card) return;
  const tg = e.target;
  if (tg.closest?.('.input__grip')) { e.preventDefault(); return; } // the grip only drags: a click must not open or close the card
  if (card.classList.contains('station-card')) { // a station: its logo, a stream to add, delete
    if (logoClick(tg, card)) return;
    if (tg.closest('.st-swatch')) {
      card._color = tg.closest('.st-swatch').dataset.color;
      for (const b of card.querySelectorAll('.st-swatch')) b.classList.toggle('is-on', b.dataset.color === card._color);
      setDirty(true);
    } else if (tg.closest('.st-add')) {
      addInput('stream', { stationId: card.dataset.id });
    } else if (tg.closest('.st-del')) {
      const free = $('inputsList');
      for (const c of [...card.querySelectorAll('.st-streams > .input')]) free.appendChild(c); // its streams stay, free
      card.remove();
      updateInputsFooter();
      $('stationsEmpty').classList.toggle('hidden', !!document.querySelector('#stationsList .station-card'));
      refreshStationCards(); // its streams are free again
      setDirty(true);
    }
    return;
  }
  const mv = tg.closest?.('.in-up, .in-down');
  if (mv) {
    e.preventDefault(); // a click inside the summary would open or close the card
    const list = card.parentElement; // a station or the free ones
    const cardsHere = [...list.children].filter((c) => c.classList.contains('input'));
    const ids = cardsHere.map((c) => c.dataset.id);
    const next = moveItem(ids, ids.indexOf(card.dataset.id), mv.classList.contains('in-up') ? -1 : 1);
    const byId = new Map(cardsHere.map((c) => [c.dataset.id, c]));
    next.forEach((id) => list.appendChild(byId.get(id)));
    updateInputsFooter();
    setDirty(true);
    mv.focus();
    return;
  }
  if (tg.classList.contains('in-rule-add')) {
    const inp = readInputs().find((i) => i.id === card.dataset.id);
    card.querySelector('.rules').appendChild(buildRule({ days: [1, 2, 3, 4, 5], from: '00:00', to: '06:00', mode: 'off', thresholdDb: inp.thresholdDb, minSilenceSec: inp.minSilenceSec }));
    setDirty(true);
  } else if (tg.classList.contains('rule-remove')) {
    tg.closest('.rule').remove();
    setDirty(true);
  } else if (tg.classList.contains('in-unstation')) {
    moveCardTo(card, '');
  } else if (tg.classList.contains('in-remove')) {
    card.remove();
    updateInputsFooter();
    setDirty(true);
  } else if (tg.classList.contains('chip')) {
    card.querySelector('.in-min').value = tg.dataset.sec;
    setDirty(true);
  } else if (logoClick(tg, card)) {
    return;
  } else if (tg.classList.contains('in-refresh')) {
    loadDevices();
  }
}

function showTab(name) {
  activeTab = name;
  for (const b of document.querySelectorAll('.tab')) {
    const on = b.dataset.tab === name;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  for (const p of document.querySelectorAll('.tabpane')) p.classList.toggle('is-active', p.dataset.pane === name);
}

// ---- settings form: the rest -------------------------------------------------------------------------
function renderRecipients(list) {
  const box = $('tRecipients');
  box.replaceChildren();
  for (const r of list) addRecipientRow(r);
}

function addRecipientRow(r = { chatId: '', note: '' }) {
  const row = el('div', 'rec');
  const chat = el('input');
  chat.type = 'text';
  chat.value = r.chatId;
  chat.placeholder = t('set.tg.chat');
  chat.setAttribute('aria-label', t('set.tg.chat'));
  chat.spellcheck = false;
  const note = el('input');
  note.type = 'text';
  note.value = r.note || '';
  note.placeholder = t('set.tg.note');
  note.setAttribute('aria-label', t('set.tg.note'));
  const rm = tel('button', 'btn btn--small btn--ghost', 'set.tg.remove');
  rm.type = 'button';
  rm.addEventListener('click', () => {
    row.remove();
    setDirty(true);
  });
  row.append(chat, note, rm);
  $('tRecipients').appendChild(row);
}

// Is the key combination that silences the alarm registered with the system? (empty: none)
async function refreshShortcutState() {
  let st = { state: 'off' };
  try {
    st = (await api.monitor.shortcutState()) || st;
  } catch {
    /* the text says "not active" */
  }
  const el = $('nSndKeyState');
  el.textContent = st.state === 'active' ? t('set.snd.key.active', { key: st.accelerator }) : st.state === 'error' ? t('set.snd.key.error', { key: st.accelerator }) : '';
  el.classList.toggle('hidden', st.state === 'off');
}

// Where the trap listener is (SNMP inputs): listening on a port, off, or the reason it cannot listen.
async function refreshTrapState() {
  let st = { state: 'off' };
  try {
    st = (await api.monitor.snmpTrapState()) || st;
  } catch {
    /* the main process answers or the text says "not listening" */
  }
  $('sTrapState').textContent = st.state === 'listening' ? t('set.snmp.trap.listening', { port: st.port }) : st.state === 'error' ? t('set.snmp.trap.error', { message: st.message || st.code || '' }) : t('set.snmp.trap.off');
}

function fillForm() {
  if (!settings) return;
  const s = settings;
  renderStationsList();
  renderInputsList();
  refreshStationCards();
  $('sTraps').checked = s.snmp.traps;
  $('sTrapPort').value = s.snmp.trapPort;
  refreshTrapState();
  $('nDesktop').checked = s.notifications.desktop;
  $('nReminder').value = s.notifications.reminderMin;
  $('nSound').checked = s.notifications.sound.enabled;
  $('nVol').value = Math.round(s.notifications.sound.volume * 100);
  $('nSndCont').value = s.notifications.sound.continuousMin;
  $('nSndRepeat').value = s.notifications.sound.repeatMin;
  $('nSndKey').value = s.notifications.sound.shortcut;
  refreshShortcutState();
  $('hEnable').checked = s.heartbeat.enabled;
  $('hUrl').value = s.heartbeat.url;
  $('hMin').value = s.heartbeat.intervalMin;
  $('hBad').classList.add('hidden');
  const m = s.notifications.email;
  $('mEnable').checked = m.enabled;
  $('mHost').value = m.host;
  $('mPort').value = m.port;
  $('mSecure').checked = m.secure;
  $('mUser').value = m.user;
  $('mPass').value = m.pass;
  $('mFrom').value = m.from;
  $('mTo').value = m.recipients.join(', ');
  $('mToBad').classList.add('hidden');
  $('uAlert').checked = s.notifications.updateAlert;
  const tg = s.notifications.telegram;
  $('tEnable').checked = tg.enabled;
  $('tToken').value = tg.botToken;
  $('tCmd').checked = tg.commands === true;
  const wh = s.notifications.webhook;
  $('wEnable').checked = wh.enabled;
  $('wUrl').value = wh.url;
  $('wMethod').value = wh.method;
  $('wAuth').value = wh.authHeader;
  $('wBad').classList.add('hidden');
  renderRecipients(tg.recipients);
  $('gBoot').checked = s.general.startOnBoot;
  $('gMin').checked = s.general.startMinimized;
  $('gAuto').checked = s.general.autoStartMonitoring;
  $('gAwake').checked = s.general.keepAwake;
  $('gCloseHint').checked = !s.closeHintHidden;
  $('gUpd').checked = s.general.checkUpdates;
  $('gRet').value = s.general.retentionDays;
  $('gMicroOn').checked = s.general.microSilences !== false;
  $('gMicro').value = s.general.microRetentionDays;
  $('gInst').value = s.installationName;
  $('gInst').placeholder = info.host || '';
  fillTemplates(s.notifications.templates);
  $('grEnable').checked = s.notifications.grouping.enabled;
  $('grWindow').value = s.notifications.grouping.windowSec;
  $('grFirst').checked = s.notifications.grouping.firstNow;
  $('dGlow').value = s.display.edgeGlow;
  $('dWall').checked = s.display.startInWall;
  $('dName').value = s.display.wallNameSize;
  $('dLogo').value = s.display.wallLogo;
  $('dLogoOp').value = Math.round(s.display.wallLogoOpacity * 100);
  $('dClock').value = s.display.wallClock;
  $('dFocus').value = String(s.display.wallFocusSec);
  $('dHideBar').checked = !!s.window.hideMenuBar;
  syncDisplayFields();
  resetEyes();
  setDirty(false);
}

// ---- wording of the alerts (Settings → Alerts) ---------------------------------------------------------
let tplDraft = {}; // { kind: { subject, body } } as edited, saved with the form
const tplIsGroup = (k) => k.startsWith('group');
function fillTemplates(templates) {
  tplDraft = {};
  for (const k of TEMPLATE_KINDS) tplDraft[k] = { subject: templates?.[k]?.subject || '', body: templates?.[k]?.body || '' };
  const sel = $('tplKind');
  const keep = sel.value || TEMPLATE_KINDS[0];
  sel.replaceChildren(...TEMPLATE_KINDS.map((k) => new Option(t(`set.tpl.kind.${k}`), k)));
  sel.value = keep;
  showTemplate();
}
function showTemplate() {
  const k = $('tplKind').value;
  $('tplSubject').value = tplDraft[k].subject;
  $('tplBody').value = tplDraft[k].body;
  const vars = (tplIsGroup(k) ? TEMPLATE_VARS.group : TEMPLATE_VARS.single).map((v) => `{${v}}`).join('  ');
  $('tplVars').textContent = `${t('set.tpl.vars')} ${vars}`;
}
function editTemplate() {
  const k = $('tplKind').value;
  tplDraft[k] = { subject: $('tplSubject').value, body: $('tplBody').value };
}

const syncDisplayFields = () => $('dLogoOpField').classList.toggle('hidden', $('dLogo').value !== 'faded');

function readForm() {
  const recipients = [...$('tRecipients').querySelectorAll('.rec')].map((row) => {
    const [chat, note] = row.querySelectorAll('input');
    return { chatId: chat.value.trim(), note: note.value.trim() };
  });
  return {
    stations: readStations(),
    inputs: readInputs(),
    notifications: {
      desktop: $('nDesktop').checked,
      reminderMin: Number($('nReminder').value) || 0,
      sound: { enabled: $('nSound').checked, volume: (Number($('nVol').value) || 60) / 100, continuousMin: Number($('nSndCont').value) || 0, repeatMin: $('nSndRepeat').value === '' ? 10 : Number($('nSndRepeat').value) || 0, shortcut: $('nSndKey').value.trim() },
      email: { enabled: $('mEnable').checked, host: $('mHost').value.trim(), port: Number($('mPort').value) || 587, secure: $('mSecure').checked, user: $('mUser').value.trim(), pass: $('mPass').value, from: $('mFrom').value.trim(), recipients: parseAddresses($('mTo').value).valid },
      telegram: { enabled: $('tEnable').checked, botToken: $('tToken').value.trim(), recipients, commands: $('tCmd').checked },
      webhook: { enabled: $('wEnable').checked, url: $('wUrl').value.trim(), method: $('wMethod').value, authHeader: $('wAuth').value.trim() },
      updateAlert: $('uAlert').checked,
      templates: tplDraft,
      grouping: { enabled: $('grEnable').checked, windowSec: Number($('grWindow').value) || 60, firstNow: $('grFirst').checked }
    },
    snmp: { traps: $('sTraps').checked, trapPort: Number($('sTrapPort').value) || 1162 },
    installationName: $('gInst').value.trim(),
    closeHintHidden: !$('gCloseHint').checked,
    heartbeat: { enabled: $('hEnable').checked, url: $('hUrl').value.trim(), intervalMin: Number($('hMin').value) || 5 },
    display: { edgeGlow: $('dGlow').value, startInWall: $('dWall').checked, wallNameSize: $('dName').value, wallLogo: $('dLogo').value, wallLogoOpacity: (Number($('dLogoOp').value) || 20) / 100, wallClock: $('dClock').value, wallFocusSec: Number($('dFocus').value) },
    general: { startOnBoot: $('gBoot').checked, startMinimized: $('gMin').checked, autoStartMonitoring: $('gAuto').checked, keepAwake: $('gAwake').checked, checkUpdates: $('gUpd').checked, retentionDays: Number($('gRet').value) || 365, microSilences: $('gMicroOn').checked, microRetentionDays: Number($('gMicro').value) || 30 }
  };
}

// Shows the recipients as they will be used and says which typed addresses were left out.
function normaliseRecipients() {
  const { valid, dropped } = parseAddresses($('mTo').value);
  $('mTo').value = valid.join(', ');
  const bad = $('mToBad');
  bad.textContent = dropped.length ? t('set.mail.dropped', { list: dropped.join(', ') }) : '';
  bad.classList.toggle('hidden', !dropped.length);
}

// Red field + aria-invalid on a field that failed the check (cleared as soon as the text is valid again).
function markInvalid(field, on) {
  if (!field) return;
  field.classList.toggle('is-invalid', on);
  if (on) field.setAttribute('aria-invalid', 'true');
  else field.removeAttribute('aria-invalid');
}

async function saveForm(e) {
  e?.preventDefault();
  normaliseRecipients();
  const patch = readForm();
  let bad = false;
  for (const card of flowCards()) {
    const inp = patch.inputs.find((i) => i.id === card.dataset.id);
    const invalid = inp.enabled && (inp.type === 'stream' ? !validUrl(inp.streamUrl) : inp.type === 'snmp' ? !parseSnmpAddress(inp.streamUrl) || !isValidOid(inp.snmpOid) || !parseNormal(inp.snmpNormal) : false);
    card.querySelector('.in-bad')?.classList.toggle('hidden', !invalid);
    markInvalid(card.querySelector('.in-url') || card.querySelector('.in-snmp-host'), invalid); // the field itself turns red, not only the text under it
    card.classList.toggle('has-error', invalid);
    if (invalid) {
      card.open = true;
      bad = true;
    }
  }
  const hbBad = patch.heartbeat.enabled && !validUrl(patch.heartbeat.url);
  $('hBad').classList.toggle('hidden', !hbBad);
  markInvalid($('hUrl'), hbBad);
  const whBad = patch.notifications.webhook.enabled && !validUrl(patch.notifications.webhook.url);
  $('wBad').classList.toggle('hidden', !whBad);
  markInvalid($('wUrl'), whBad);
  if (bad || hbBad || whBad) {
    const st = $('saveState');
    st.textContent = t('set.notSaved');
    st.classList.add('is-dirty');
    const first = bad ? document.querySelector('#inputsCard .in-url.is-invalid') : hbBad ? $('hUrl') : $('wUrl');
    first?.scrollIntoView({ block: 'center' });
    first?.focus({ preventScroll: true });
    return;
  }
  if (patch.inputs.some((i) => i.type === 'device' && i.enabled) && !settings.micExplained) {
    if (!(await askMic())) return;
    patch.micExplained = true;
  }
  // a new picture goes into the library (the same picture again gives the logo that is already there); the input then points to it
  for (const card of document.querySelectorAll('#stationsList .input, #inputsList .input')) {
    if (!card._logo) continue;
    const r = await api.logos.add(card._logo);
    if (!r.ok) {
      card.open = true;
      card.querySelector('.in-logo-bad').classList.remove('hidden');
      return;
    }
    card._logoId = r.id;
    card._logo = undefined;
    const target = (card.classList.contains('station-card') ? patch.stations : patch.inputs).find((x) => x.id === card.dataset.id);
    if (target) target.logo = r.id;
  }
  logos = await api.logos.all();
  settings = await api.settings.update(patch);
  fillForm();
  startError = null;
  applyDisplay();
  renderAll();
  $('saveState').textContent = t('set.saved');
  setTimeout(() => {
    if (!dirty) $('saveState').textContent = '';
  }, 2500);
}

async function loadDevices() {
  if (!settings.micExplained && !(await askMic())) return;
  if (!settings.micExplained) settings = await api.settings.update({ micExplained: true });
  try {
    const r = await api.audio.devices();
    devices = r.devices;
    devicesDenied = !r.granted;
  } catch {
    devices = [];
    devicesDenied = true;
  }
  for (const sel of document.querySelectorAll('#inputsCard .in-device')) {
    const label = optionName(sel.selectedOptions[0]);
    fillDeviceSelect(sel, sel.value, label);
  }
  channelCounts.clear();
  for (const card of flowCards().filter((c) => c.dataset.type === 'device')) fitChannelChoices(card);
  $('devDenied').classList.toggle('hidden', !devicesDenied);
  renderStatus();
}

function askMic() {
  return new Promise((resolve) => {
    const dlg = $('micDlg');
    const done = (ok) => {
      dlg.close();
      $('micOk').removeEventListener('click', yes);
      $('micCancel').removeEventListener('click', no);
      dlg.removeEventListener('cancel', no);
      resolve(ok);
    };
    const yes = () => done(true);
    const no = () => done(false);
    $('micOk').addEventListener('click', yes);
    $('micCancel').addEventListener('click', no);
    dlg.addEventListener('cancel', no);
    dlg.showModal();
  });
}

async function testChannel(channel) {
  if (channel === 'email') normaliseRecipients();
  const form = readForm();
  const out = $({ email: 'mRes', telegram: 'tRes', webhook: 'wRes' }[channel]);
  out.className = 'testres';
  out.textContent = t('set.test.sending');
  const cfg = form.notifications[channel];
  if (channel === 'webhook' && !validUrl(cfg.url)) {
    $('wBad').classList.remove('hidden');
    out.textContent = '';
    return;
  }
  $('wBad').classList.add('hidden');
  const r = await api.notifications.test(channel, cfg);
  // The test uses what is on the screen; alerts use what is saved and only when the channel is switched on.
  const notes = [];
  if (r.ok && dirty) notes.push(t('set.test.unsaved'));
  if (r.ok && !cfg.enabled) notes.push(t('set.test.off'));
  out.textContent = r.ok ? [t('set.test.ok'), ...notes].join(' ') : t('set.test.fail', { error: r.error });
  out.classList.add(r.ok ? (notes.length ? 'is-warn' : 'is-ok') : 'is-fail');
}

// ---- alerts that could not be delivered ------------------------------------------------------------
function renderDelivery(list) {
  const box = $('deliveryWarn');
  const items = Array.isArray(list) ? list : [];
  box.textContent = items.map((f) => t(f.giveUp ? 'warn.delivery.giveup' : 'warn.delivery', { channel: t(`ch.${f.channel}`), error: f.error || '?' })).join(' · ');
  box.classList.toggle('hidden', !items.length);
}

// ---- configuration backup ----------------------------------------------------------------------------
function showBackupResult(text, ok) {
  const out = $('bkRes');
  out.className = 'testres ' + (ok ? 'is-ok' : 'is-fail');
  out.textContent = text;
}

function renderMissing(list) {
  const box = $('bkMissing');
  box.replaceChildren();
  box.classList.toggle('hidden', !list?.length);
  if (!list?.length) return;
  box.className = 'missing';
  const label = (m) => (m.kind === 'input' ? t('bk.missing.input', { name: m.name || '?' }) : t(`bk.missing.${m.kind.split('.')[0]}`));
  const ul = el('ul');
  for (const m of list) ul.appendChild(el('li', '', label(m)));
  box.append(el('strong', '', t('bk.missingTitle')), ul);
}

function askImportMode() {
  return new Promise((resolve) => {
    const dlg = $('bkDlg');
    const done = (v) => {
      dlg.close();
      $('bkDlgYes').removeEventListener('click', yes);
      $('bkDlgNo').removeEventListener('click', no);
      dlg.removeEventListener('cancel', no);
      resolve(v);
    };
    const yes = () => done(dlg.querySelector('input[name="bkMode"]:checked')?.value || 'replace');
    const no = () => done(null);
    $('bkDlgYes').addEventListener('click', yes);
    $('bkDlgNo').addEventListener('click', no);
    dlg.addEventListener('cancel', no);
    dlg.showModal();
  });
}

async function exportBackup() {
  renderMissing([]);
  if (dirty) return showBackupResult(t('bk.saveFirst'), false);
  const r = await api.backup.export($('bkSecrets').checked, $('bkLogos').checked);
  if (r.canceled) return showBackupResult('', true);
  const mb = (n) => (n / 1_000_000).toFixed(1);
  if (r.error === 'too-big-logos') return showBackupResult(t('bk.err.too-big-logos', { size: mb(r.size), limit: mb(r.limit) }), false);
  showBackupResult(r.ok ? t('bk.exported', { file: r.file }) : t('bk.failed', { error: r.error }), r.ok);
}

async function importBackup() {
  renderMissing([]);
  if (dirty) return showBackupResult(t('bk.saveFirst'), false);
  const mode = await askImportMode();
  if (!mode) return;
  const r = await api.backup.import(mode);
  if (r.canceled) return showBackupResult('', true);
  if (!r.ok) return showBackupResult(r.error in { invalid: 1, 'wrong-app': 1, 'too-big': 1 } ? t(`bk.err.${r.error}`) : t('bk.failed', { error: r.error }), false);
  settings = await api.settings.get();
  fillForm();
  renderAll();
  showBackupResult(t('bk.imported') + (r.added != null ? ' ' + t('bk.importedAdd', { n: r.added }) : ''), true);
  renderMissing(r.missing);
}

// ---- guided update: banner + Settings → Updates (apps/COMMON-FEATURES.md, section 4) ---------------------------------
const mb = (n) => (n / 1048576).toFixed(1);

function btn(key, cls, onClick, icon) {
  const b = el('button', `btn btn--small ${cls || ''}`.trim());
  b.type = 'button';
  if (icon) b.append(el('span', `ico ico--${icon}`));
  b.append(el('span', '', t(key)));
  b.addEventListener('click', onClick);
  return b;
}

// what the window is doing now: idle | downloading | ready | error | installing (the main process knows the rest)
function updPhase() {
  const v = upd.view;
  if (upd.phase === 'idle' && v?.downloaded && v.info?.available) return 'ready';
  return upd.phase;
}

function updateButtons(into, phase, v) {
  into.replaceChildren();
  const notes = btn('upd.notes', 'btn--ghost', () => api.updates.openPage());
  if (phase === 'downloading') into.append(btn('upd.cancel', '', () => api.updates.cancel()));
  else if (phase === 'ready') into.append(btn('upd.install', 'btn--primary', () => installNow(false)), notes);
  else if (phase === 'error') into.append(btn('upd.tryAgain', 'btn--primary', startDownload), notes);
  else if (phase === 'installing') return;
  else if (v?.info?.available) {
    if (v.info.canDownload) into.append(btn('upd.dlInstall', 'btn--primary', startDownload, 'download'));
    into.append(btn('upd.later', '', remindLater), btn('upd.skip', '', skipVersion), notes);
  }
}

function renderUpdateUi() {
  const v = upd.view;
  const u = v?.info;
  const phase = updPhase();
  const available = !!(u?.ok && u.available);
  const visible = phase !== 'idle' ? true : available && (v.banner === 'show' || upd.forceShow);
  const bar = $('updateBanner');
  bar.classList.toggle('hidden', !visible);
  if (visible) {
    let title = '';
    if (phase === 'ready') title = t('upd.ready', { v: u.latest });
    else if (phase === 'error') title = t('upd.error', { error: upd.error });
    else if (phase === 'installing') title = t(`upd.after.${upd.after}`);
    else title = t('upd.availFull', { v: u.latest, cur: u.current });
    $('updTitle').textContent = title;
    $('updNotes').textContent = phase === 'idle' ? [u.notes, u.installer ? '' : t('upd.nomatch')].filter(Boolean).join('\n') : '';
    const prog = $('updProgress');
    prog.classList.toggle('hidden', phase !== 'downloading');
    if (phase === 'downloading') paintProgress();
    updateButtons($('updBtns'), phase, v);
  }
  // Settings → Updates
  $('updCurrent').textContent = t('upd.current', { v: info.version });
  const lc = v?.lastCheck;
  $('updLast').textContent = lc ? t('upd.lastCheck', { when: formatDateTime(lc.at, lang), result: lc.ok ? t('upd.resultOk') : t('upd.resultFail', { error: lc.error }) }) : t('upd.never');
  const res = $('updRes');
  res.className = 'testres';
  if (upd.checking) res.textContent = t('upd.checking');
  else if (upd.message) res.textContent = upd.message;
  else if (u && !u.ok) {
    res.textContent = t('upd.fail', { error: u.error });
    res.classList.add('is-fail');
  } else if (available && !visible) {
    res.textContent = t(v.banner === 'skipped' ? 'upd.hidden.skipped' : 'upd.hidden.snoozed', { v: u.latest });
    res.classList.add('is-warn');
  } else if (available) res.textContent = t('upd.availFull', { v: u.latest, cur: u.current });
  else if (u?.ok) res.textContent = t('upd.none');
  else res.textContent = '';
  const cardBtns = $('updCardBtns');
  updateButtons(cardBtns, phase === 'idle' && available && !visible ? 'idle' : phase === 'idle' ? 'none' : phase, v);
  if (phase === 'idle' && available && !visible) cardBtns.prepend(btn('upd.show', '', () => { upd.forceShow = true; renderUpdateUi(); }));
  $('updCheck').disabled = !!upd.checking || phase === 'downloading';
}

function paintProgress() {
  const { got, total } = upd;
  const pct = total ? Math.min(100, Math.round((got / total) * 100)) : 0;
  $('updFill').style.width = `${total ? pct : 8}%`;
  $('updPct').textContent = total ? t('upd.progress', { pct, got: mb(got), total: mb(total) }) : t('upd.progressNoTotal', { got: mb(got) });
}

async function checkUpdates() {
  upd.checking = true;
  upd.message = '';
  renderUpdateUi();
  try {
    upd.view = await api.updates.check();
    upd.forceShow = !!upd.view.info?.available;
  } finally {
    upd.checking = false;
  }
  renderUpdateUi();
  return upd.view;
}

async function startDownload() {
  upd.phase = 'downloading';
  upd.got = upd.total = 0;
  upd.message = '';
  renderUpdateUi();
  const r = await api.updates.download();
  upd.view = await api.updates.state();
  if (r.ok) upd.phase = 'ready';
  else if (r.error === 'cancelled') {
    upd.phase = 'idle';
    upd.message = t('upd.cancelled');
  } else {
    upd.phase = 'error';
    upd.error = r.error;
  }
  renderUpdateUi();
}

async function installNow(confirmed) {
  const r = await api.updates.install(confirmed);
  if (!r.ok && r.error === 'confirm') {
    if (await askInstall()) installNow(true);
    return;
  }
  if (!r.ok) {
    upd.phase = 'error';
    upd.error = r.error;
  } else {
    upd.phase = 'installing';
    upd.after = r.kind;
  }
  renderUpdateUi();
}

function askInstall() {
  return new Promise((resolve) => {
    const dlg = $('updDlg');
    const done = (v) => {
      dlg.close();
      $('updDlgYes').removeEventListener('click', yes);
      $('updDlgNo').removeEventListener('click', no);
      dlg.removeEventListener('cancel', no);
      resolve(v);
    };
    const yes = () => done(true);
    const no = () => done(false);
    $('updDlgYes').addEventListener('click', yes);
    $('updDlgNo').addEventListener('click', no);
    dlg.addEventListener('cancel', no);
    dlg.showModal();
  });
}

async function remindLater() {
  upd.view = await api.updates.remind();
  upd.forceShow = false;
  renderUpdateUi();
}

async function skipVersion() {
  upd.view = await api.updates.skip();
  upd.forceShow = false;
  renderUpdateUi();
}

// "What's new" after an update: the bullets of this version from the bundled CHANGELOG, shown once
function inline(text) {
  const out = document.createDocumentFragment();
  for (const part of String(text).split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
    if (!part) continue;
    if (part.startsWith('**')) out.append(el('strong', '', part.slice(2, -2)));
    else if (part.startsWith('`')) out.append(el('code', '', part.slice(1, -1)));
    else out.append(part);
  }
  return out;
}

// The window after an update from a version with the browser engine: what the new audio engine and the stations are, once.
function fillIntro(box) {
  box.replaceChildren();
  const h = (key) => box.appendChild(tel('h3', '', key));
  const p = (key) => box.appendChild(tel('p', '', key));
  const ul = (keys) => {
    const u = el('ul');
    for (const k of keys) u.appendChild(tel('li', '', k));
    box.appendChild(u);
  };
  box.appendChild(tel('p', '', 'whatsnew.intro.lead'));
  h('whatsnew.engine.h');
  p('whatsnew.engine.p');
  ul(['whatsnew.engine.b1', 'whatsnew.engine.b2', 'whatsnew.engine.b3', 'whatsnew.engine.b5', 'whatsnew.engine.b6', 'whatsnew.engine.b4']);
  h('whatsnew.st.h');
  p('whatsnew.st.p');
  h('whatsnew.al.h');
  p('whatsnew.al.p');
  box.classList.remove('hidden');
}

async function showWhatsNew() {
  const nw = await api.updates.whatsNew();
  if (!nw) return;
  if (nw.intro) fillIntro($('newDlgIntro'));
  else $('newDlgIntro').classList.add('hidden');
  $('newDlgTitle').textContent = t('whatsnew.title', { v: nw.version });
  const list = $('newDlgList');
  list.replaceChildren();
  if (!nw.bullets.length) list.appendChild(el('li', '', t('whatsnew.none')));
  for (const b of nw.bullets) {
    const li = el('li');
    li.appendChild(inline(b));
    list.appendChild(li);
  }
  $('newDlgClose').onclick = async () => {
    $('newDlg').close();
    await api.updates.whatsNewSeen();
  };
  $('newDlg').addEventListener('cancel', () => api.updates.whatsNewSeen(), { once: true });
  $('newDlg').showModal();
}

// Help & about: support
async function copySupport() {
  const out = $('helpRes');
  out.className = 'testres';
  try {
    const text = await api.app.supportInfo();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    out.textContent = t('help.copied');
    out.classList.add('is-ok');
  } catch (err) {
    out.textContent = String(err.message || err);
    out.classList.add('is-fail');
  }
}

// ---- navigation and wiring -----------------------------------------------------------------------------
function showView(name) {
  for (const v of ['dashboard', 'log', 'settings', 'help']) $(`view-${v}`).classList.toggle('hidden', v !== name);
  for (const b of document.querySelectorAll('.nav__item')) b.classList.toggle('is-active', b.dataset.view === name);
  if (name === 'dashboard') refreshStats();
  if (name === 'log') refreshEvents();
  if (name === 'settings') {
    if (!dirty) fillForm();
    showTab(activeTab);
    resetEyes();
  }
  closePauseMenu();
  document.querySelector('.main').scrollTo(0, 0);
}

// The switch "By station / By input": in the dashboard, the compact view and the wall display. It is there only when there
// is a station; what it chooses is saved (Settings → display.view) and counts everywhere.
function renderViewButtons() {
  const has = (settings.stations || []).length > 0;
  const byStation = settings.display.view === 'stations';
  for (const b of document.querySelectorAll('.js-view')) {
    b.classList.toggle('hidden', !has);
    b.textContent = t(byStation ? 'view.byInput' : 'view.byStation');
    b.setAttribute('aria-pressed', String(byStation));
  }
}
async function toggleView() {
  settings = await api.settings.update({ display: { view: settings.display.view === 'stations' ? 'inputs' : 'stations' } });
  renderViewButtons();
  renderTiles();
}

function renderAll() {
  applyI18n();
  renderViewButtons();
  buildLangSelect();
  $('themeSel').value = settings.theme;
  chartInput = fillInputSelect($('chartInput'), chartInput);
  logInput = fillInputSelect($('logInput'), logInput);
  renderStatus();
  renderChart();
  renderKpis();
  renderRecent();
  renderLog();
  renderUpdateUi();
  updateInputsFooter();
  applyDisplay();
  if (!dirty) fillForm();
  showTab(activeTab);
}

function buildLangSelect() {
  const sel = $('langSel');
  sel.replaceChildren();
  for (const [code, name] of Object.entries(LANGS)) sel.appendChild(new Option(name, code));
  sel.value = lang;
}

async function onStartClick() {
  startError = null;
  if (status.running) {
    await api.monitor.stop();
    return;
  }
  const needsMic = settings.inputs.some((i) => i.enabled && i.type === 'device');
  if (needsMic && !settings.micExplained) {
    if (!(await askMic())) return;
    settings = await api.settings.update({ micExplained: true });
  }
  if (!settings.inputs.some((i) => i.enabled)) {
    showView('settings');
    return;
  }
  const r = await api.monitor.start();
  if (!r.ok) {
    startError = r.reason === 'mic-denied' ? t('mic.denied') : t('start.noInput');
    renderStatus();
  }
}

function wire() {
  for (const b of document.querySelectorAll('.nav__item')) b.addEventListener('click', () => showView(b.dataset.view));
  $('startBtn').addEventListener('click', onStartClick);
  $('wallBtn').addEventListener('click', () => setWall(true));
  for (const b of document.querySelectorAll('.js-view')) b.addEventListener('click', toggleView);
  for (const b of document.querySelectorAll('.js-compact')) {
    b.addEventListener('click', async () => {
      settings = await api.window.setView('compact', !settings.window.compact);
      applyDisplay();
      renderAll();
    });
  }
  for (const b of document.querySelectorAll('.js-top')) {
    b.addEventListener('click', async () => {
      settings = await api.window.setView('alwaysOnTop', !settings.window.alwaysOnTop);
      applyDisplay();
    });
  }
  $('wallExit').addEventListener('click', () => setWall(false));
  $('wallBack').addEventListener('click', () => setWallFocus(''));
  for (const ev of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(ev, () => { if (wallFocus) wallFocusSince = Date.now(); }, true); // someone is using the screen: the focus stays
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openMenu) closePauseMenu();
    else if (e.key === 'Escape' && wall) { if (wallFocus) setWallFocus(''); else setWall(false); }
  });
  document.addEventListener('mousemove', wakeCursor);
  $('setupBtn').addEventListener('click', () => showView('settings'));
  $('allLogBtn').addEventListener('click', () => showView('log'));
  for (const b of document.querySelectorAll('.tab')) b.addEventListener('click', () => showTab(b.dataset.tab));
  document.addEventListener('click', (e) => {
    if (openMenu && !openMenu.contains(e.target)) closePauseMenu();
  });
  window.addEventListener('blur', closePauseMenu);
  addEye($('mPass'));
  addEye($('tToken'));
  $('dLogo').addEventListener('change', syncDisplayFields);
  if (/Mac/.test(navigator.platform || '')) $('dHideBarField').classList.add('hidden'); // macOS has its menu bar at the top of the screen
  $('dHideBar').addEventListener('change', async () => { // takes effect at once, like the other switches of the window
    settings = await api.window.setView('hideMenuBar', $('dHideBar').checked);
  });
  for (const b of document.querySelectorAll('[data-days]')) {
    b.addEventListener('click', () => {
      chartDays = Number(b.dataset.days);
      for (const x of document.querySelectorAll('[data-days]')) x.classList.toggle('is-active', x === b);
      refreshStats();
    });
  }
  $('chartInput').addEventListener('change', (e) => {
    chartInput = e.target.value;
    refreshStats();
    renderRecent();
  });
  $('logInput').addEventListener('change', (e) => {
    logInput = e.target.value;
    renderLog();
  });
  for (const b of document.querySelectorAll('[data-filter]')) {
    b.addEventListener('click', () => {
      logFilter = b.dataset.filter;
      for (const x of document.querySelectorAll('[data-filter]')) x.classList.toggle('is-active', x === b);
      renderLog();
    });
  }
  $('exportCsv').addEventListener('click', () => doExport('csv'));
  $('reportPeriod').addEventListener('change', (e) => {
    reportPeriod = e.target.value;
    refreshReport();
  });
  $('reportCsv').addEventListener('click', doExportReport);
  $('exportJson').addEventListener('click', () => doExport('json'));
  $('clearLog').addEventListener('click', () => $('confirmDlg').showModal());
  $('confirmNo').addEventListener('click', () => $('confirmDlg').close());
  $('confirmYes').addEventListener('click', async () => {
    $('confirmDlg').close();
    await api.events.clear();
  });

  $('langSel').addEventListener('change', async (e) => {
    lang = e.target.value;
    t = makeT(lang);
    settings = await api.settings.update({ language: lang });
    renderAll();
  });
  $('themeSel').addEventListener('change', async (e) => {
    settings = await api.settings.update({ theme: e.target.value });
    applyTheme();
  });

  const form = $('settingsForm');
  form.addEventListener('submit', saveForm);
  form.addEventListener('input', (e) => {
    if (e.target.closest('#bkCard')) return; // the backup box is not a setting
    if (e.target.id === 'tplSubject' || e.target.id === 'tplBody') editTemplate();
    onInputsEvent(e);
    setDirty(true);
  });
  form.addEventListener('change', (e) => {
    if (e.target.closest('#bkCard')) return;
    if (e.target.id === 'tplKind') return showTemplate(); // choosing which message to edit is not a change of the settings
    onInputsEvent(e);
    setDirty(true);
  });
  $('tplDefault').addEventListener('click', () => {
    $('tplSubject').value = '';
    $('tplBody').value = '';
    editTemplate();
    setDirty(true);
  });
  $('mTo').addEventListener('change', normaliseRecipients);
  $('hUrl').addEventListener('input', () => {
    if ($('hUrl').classList.contains('is-invalid') && validUrl($('hUrl').value.trim())) {
      markInvalid($('hUrl'), false);
      $('hBad').classList.add('hidden');
    }
  });
  wireDragAndDrop();
  $('inputsList').addEventListener('click', onInputsClick);
  $('stationsList').addEventListener('click', onInputsClick);
  $('addStation').addEventListener('click', addStation);
  $('addStream').addEventListener('click', () => addInput('stream'));
  $('addSnmp').addEventListener('click', () => addInput('snmp'));
  $('addDevice').addEventListener('click', () => {
    addInput('device');
    if (settings.micExplained) loadDevices();
  });
  $('revertBtn').addEventListener('click', () => fillForm());
  $('micWhy').addEventListener('click', () => askMic());
  $('tAdd').addEventListener('click', () => {
    addRecipientRow();
    setDirty(true);
  });
  $('sndTest').addEventListener('click', () => api.audio.testSound((Number($('nVol').value) || 60) / 100));
  $('muteBtn').addEventListener('click', () => api.monitor.muteAlarm());
  $('hTest').addEventListener('click', async () => {
    const out = $('hRes');
    out.className = 'testres';
    const url = $('hUrl').value.trim();
    if (!validUrl(url)) {
      $('hBad').classList.remove('hidden');
      return;
    }
    $('hBad').classList.add('hidden');
    out.textContent = t('set.test.sending');
    const r = await api.heartbeat.test(url);
    out.textContent = r.ok ? t('set.hb.ok') : t('set.hb.fail', { error: r.error });
    out.classList.add(r.ok ? 'is-ok' : 'is-fail');
  });
  $('bkSecrets').addEventListener('change', () => $('bkWarn').classList.toggle('hidden', !$('bkSecrets').checked));
  $('bkExport').addEventListener('click', exportBackup);
  $('bkImport').addEventListener('click', importBackup);
  $('mTest').addEventListener('click', () => testChannel('email'));
  $('tTest').addEventListener('click', () => testChannel('telegram'));
  $('wTest').addEventListener('click', () => testChannel('webhook'));

  $('updCheck').addEventListener('click', checkUpdates);
  $('helpCopy').addEventListener('click', copySupport);
  $('helpLogs').addEventListener('click', () => api.app.openLogs());
  $('helpCheck').addEventListener('click', async () => {
    const out = $('helpRes');
    out.className = 'testres';
    out.textContent = t('upd.checking');
    const v = await checkUpdates();
    const i = v.info;
    out.textContent = !i?.ok ? t('upd.fail', { error: i?.error || '?' }) : i.available ? t('upd.availFull', { v: i.latest, cur: i.current }) : t('upd.none');
    out.classList.add(i?.ok ? 'is-ok' : 'is-fail');
  });
  for (const b of document.querySelectorAll('[data-ext]')) b.addEventListener('click', () => api.app.openExternal(b.dataset.ext));
  // The jar is a second link to the same page; keyboard and screen readers keep the button.
  // The page of the app on the site: a link in the Updates page and the logo at the top of the side bar (also with the keyboard).
  $('updSite').addEventListener('click', () => api.app.openExternal(siteUrl(lang)));
  const openSite = () => api.app.openExternal(siteUrl(lang));
  $('brandLink').addEventListener('click', openSite);
  $('brandLink').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSite(); } });
  for (const id of ['tipBtn', 'tipJar']) $(id).addEventListener('click', () => api.app.openExternal(tipUrl(lang)));

  api.monitor.nowPlaying().then((m) => { nowPlaying = m || {}; renderNowPlaying(); }).catch(() => {});
  api.on.nowPlaying((m) => { nowPlaying = m || {}; renderNowPlaying(); });
  api.on.status((st) => {
    status = st;
    renderStatus();
  });
  api.on.levels(onLevels);
  api.on.wallExit(() => setWall(false, false));
  trackTopbarHeight();
  api.on.eventsChanged(() => {
    refreshEvents();
    refreshStats();
  });
  api.on.settingsChanged(async (s) => {
    settings = s;
    $('gCloseHint').checked = !s.closeHintHidden; // ticked "Don't show again" in the box: the switch follows, even with the form open
    logos = await api.logos.all(); // an import brings logos with it
    applyDisplay(); // the compact view or always on top changed from the tray menu
    renderKpis();
    renderViewButtons();
    renderTiles(); // micro-silences switched on or off, a station added or its view changed
    chartInput = fillInputSelect($('chartInput'), chartInput);
    logInput = fillInputSelect($('logInput'), logInput);
    if (!dirty) fillForm();
  });
  const showEngineProblem = (p) => {
    const b = $('engineBanner');
    b.classList.toggle('hidden', !p);
    if (!p) return;
    $('engineBannerTitle').textContent = t(`engine.problem.${p.kind}.title`);
    $('engineBannerText').textContent = t(`engine.problem.${p.kind}.text`, { detail: p.detail || '' });
  };
  api.engine.problem().then(showEngineProblem).catch(() => {});
  api.on.engineProblem(showEngineProblem);
  api.on.updateAvailable((view) => {
    upd.view = view;
    renderUpdateUi();
  });
  api.on.delivery(renderDelivery);
  window.addEventListener('resize', () => requestAnimationFrame(() => { fitWallGrid(); fitWallNames(); }));
  // Compact view: making the window shorter keeps the end of the list in sight (the top rows go first, the bar on top stays);
  // a list that was not scrolled behaves as one that is at its end.
  // The scroller of the compact view is the page itself (see the compact rules in style.css), at every width.
  const pageScroller = () => document.scrollingElement || document.documentElement;
  let atEnd = true;
  window.addEventListener('scroll', () => {
    const s = pageScroller();
    atEnd = s.scrollTop + s.clientHeight >= s.scrollHeight - 2;
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (!document.body.classList.contains('compact') || wall) return;
    const s = pageScroller();
    if (atEnd) s.scrollTop = s.scrollHeight;
  });
  api.on.updateProgress(({ got, total }) => {
    if (upd.phase !== 'downloading') return;
    upd.got = got;
    upd.total = total;
    paintProgress();
  });
}

async function init() {
  watchWallArea();
  [settings, info, status, logos, upd.view] = await Promise.all([api.settings.get(), api.app.info(), api.monitor.status(), api.logos.all(), api.updates.state()]);
  lang = settings.language;
  t = makeT(lang);
  $('ver').textContent = `v${info.version}`;
  applyTheme();
  wire();
  renderAll();
  await Promise.all([refreshEvents(), refreshStats()]);
  renderDelivery(await api.delivery.get());
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(() => {
    if (!$('view-log').classList.contains('hidden')) renderLog(); // ongoing durations
  }, 1000);
  if (settings.display.startInWall) setWall(true);
  showWhatsNew();
}

init();
