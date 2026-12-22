// Settings, event log and small runtime metadata in one JSON file, written atomically.
// Passwords and tokens can be sealed (encrypted) by the caller-supplied seal/open functions;
// the Electron main process passes safeStorage-based ones (OS keystore), tests pass none.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mapSecrets } from './secrets.js';
import { parseAddresses } from './addresses.js';
import { TEMPLATE_KINDS, TEMPLATE_LIMITS } from './messages.js';
import { DEFAULT_SCHEDULE, sanitizeSchedule } from './core/schedule.js';
import { assignColors, isColor } from './core/stations.js';
import { sanitizeFocusSeconds } from './core/wall-focus.js';
import { parseSnmpAddress, isValidOid, cleanOid, parseNormal, formatLabels, DEFAULT_TRAP_PORT, DEVA_OID, DEVA_LABELS } from './core/snmp-address.js';

export const MAX_INPUTS = 32;
export const MAX_STATIONS = 32;

// Smallest size of the window in the normal and in the compact view.
export const NORMAL_MIN = Object.freeze({ width: 760, height: 560 });
export const COMPACT_MIN = Object.freeze({ width: 280, height: 110 });

// Height of the compact view for a number of inputs when no size was saved: the bar on top (two lines when the window is narrow) plus one row per input (at most 8, then it scrolls).
export const compactHeightFor = (inputs) => 120 + 46 * Math.min(8, Math.max(1, inputs));

export const DEFAULT_INPUT = Object.freeze({
  id: '',
  name: '', // empty = derived from the stream host or the device name
  type: 'stream', // 'stream' | 'device' | 'snmp' (the state of a network device read with SNMP: src/snmp.js)
  deviceId: '', // device only; '' = system default input
  deviceLabel: '',
  stationId: '', // the station this stream belongs to ('' = none); see `stations` and src/core/stations.js
  logo: '', // id of the logo in the logo store (src/logos.js): several inputs can share one; '' = none
  channelPair: 0, // device only: 0 = channels 1-2, 1 = 3-4 … 7 = 15-16
  channelMono: 0, // device only: 0 = measure the pair above; 1-16 = measure that single channel (mono)
  streamUrl: '', // stream: its address. snmp: snmp://community@host:port (the community is a secret, handled like the credentials of a stream address)
  snmpOid: '', // snmp only: the OID of the value to watch, for example 1.3.6.1.4.1.35833.1.3.1.0 (the input of a DEVA DB8000)
  snmpNormal: '1', // snmp only: the values that mean "all well" (numbers, separated by commas); any other value is an alarm
  snmpPollSec: 5, // snmp only: how often the device is asked
  snmpLabels: '', // snmp only: names of the values, "1 = Main, 2 = Aux, 3 = MP3" (shown on the tile and in the alerts); empty = the numbers only
  thresholdDb: -50,
  minSilenceSec: 30,
  yellowDelaySec: 2, // the traffic light of the input stays green until the audio has been below the threshold this long (0 = at once)
  frozenSec: 0, // 0 = off; otherwise: a level that stays (almost) the same for this long above the threshold is an alarm ("frozen audio")
  frozenToleranceDb: 1, // how much the level may vary and still count as the same
  alerts: 'on', // 'on' (as always) | 'off' (no messages and no sound; still on the screen and in the log, outside the overall state) | 'indicator' (only AUDIO YES / AUDIO NO on the tile: no countdown, no alarm, no log)
  indicatorCounts: false, // with 'indicator': AUDIO NO also counts in the overall state (as the yellow of "counting")
  microSilences: 'default', // micro-silences in the log for this input: 'default' (as in General) | 'on' | 'off'
  nowPlaying: false, // streams only: show the song title the server sends (ICY metadata) on the tile; off unless chosen, one extra short request every 20 s (src/now-playing.js)
  schedule: DEFAULT_SCHEDULE, // monitoring hours: see src/core/schedule.js
  enabled: true
});

export const DEFAULT_SETTINGS = Object.freeze({
  language: 'en', // 'en' | 'it' | 'es' — the app always starts in English until the user changes it
  theme: 'dark', // 'dark' | 'light' | 'auto'
  stations: [], // { id, name, logo, featured, color }: a station groups the streams of one radio; `featured` is the input shown when it is closed
  snmp: { traps: true, trapPort: DEFAULT_TRAP_PORT }, // SNMP inputs: also listen for the traps the devices send (UDP port; below 1024 needs extra rights on Linux and macOS)
  inputs: [], // see DEFAULT_INPUT: any mix of sound cards (several, or several pairs of one) and streams, MAX_INPUTS in total
  installationName: '', // shown in alerts as [Dead Air Watchdog · name]; empty = the computer name
  display: {
    edgeGlow: 'wall', // screen-edge glow: 'wall' (only in wall display) | 'always' | 'off'
    startInWall: false, // open straight into the full-screen wall display (control-room monitor)
    wallNameSize: 'auto', // size of the input names in the wall display: 'auto' (shrinks long names to fit) | 'xlarge' | 'large' | 'medium' | 'small'
    wallLogo: 'large', // logo of an input in the wall display: 'small' | 'medium' | 'large' | 'faded' (big, soft, behind the tile)
    wallLogoOpacity: 0.2, // how strong the 'faded' logo is (0.05 to 0.5)
    view: 'inputs', // what the dashboard, the compact view and the wall display show: 'inputs' (a tile for each input) | 'stations' (a tile for each station, opened on its streams)
    wallClock: 'max', // size of the clock and date in the wall display: 'max' (as large as fits) | 'large' | 'normal'
    wallFocusSec: 60 // wall display by station: seconds after which the focus on one station goes back to all stations (0 = never; see src/core/wall-focus.js)
  },
  notifications: {
    desktop: true,
    reminderMin: 0, // 0 = no reminders while the alarm lasts
    sound: { enabled: false, volume: 0.6, continuousMin: 0, repeatMin: 10, shortcut: '' }, // audible alarm on this computer while dead air lasts; continuousMin: minutes of continuous sound, then one beep every repeatMin minutes (0 = continuous until the alarm ends; repeatMin 0 = then silent); shortcut: a global key combination that silences it ('' = none)
    email: { enabled: false, host: '', port: 587, secure: false, user: '', pass: '', from: '', recipients: [] }, // recipients: [address], all sent in Bcc
    telegram: { enabled: false, botToken: '', recipients: [], commands: false }, // recipients: [{ chatId, note }]; commands: the recipients can silence the alarm sound with /silenzia (src/telegram-commands.js)
    webhook: { enabled: false, url: '', method: 'POST', authHeader: '' }, // one HTTP request per alert (src/webhook.js); url and authHeader are secrets
    templates: {}, // wording of the alerts chosen by the user: { alarm|frozen|reminder|recovered|groupAlarm|groupRecovered: { subject, body } }; empty = the text of the app
    updateAlert: true, // tell by email / Telegram, once per version, that a new version is out
    grouping: { enabled: true, windowSec: 60, firstNow: true } // several inputs failing (or coming back) together: one message with the list
  },
  general: {
    startOnBoot: true,
    startMinimized: false,
    autoStartMonitoring: true,
    keepAwake: true,
    retentionDays: 365,
    microSilences: true, // write the brief drops below the threshold (micro-silences) in the event log; an input can override it
    microRetentionDays: 30, // brief drops below the threshold (micro-silences) are kept for less time than the alarms
    checkUpdates: true,
    updateRepo: 'djgragra/dead-air-watchdog' // not used by the update check (it always asks REPO of src/updater.js)
  },
  heartbeat: { enabled: false, url: '', intervalMin: 5 }, // dead man's switch: GET to a service that alerts when pings stop
  micExplained: false, // the permission explanation was shown and accepted
  closeHintHidden: false, // the user ticked "Don't show this message again" in the box shown when the window goes into the tray
  updateState: { skipVersion: '', remindUntil: 0, lastCheck: null }, // what the user decided about a new version; lastCheck { at, ok, error }
  engineIntroSeen: false, // the window about the new audio engine and the stations was shown once (see whatsnew:get)
  lastSeenVersion: '', // the version that last ran: a newer one at start-up means "updated" (What's new window)
  window: { x: null, y: null, width: 1180, height: 780, maximized: false, compact: false, alwaysOnTop: false, hideMenuBar: false }, // remembered place and size of the main window, and its view (compact, always on top, menu bar hidden in the compact view)
  compactWindow: { x: null, y: null, width: 380, height: 0 } // place and size of the compact view (height 0 = from the number of inputs)
});

// GitHub "owner/repo": owner letters, digits, hyphens; repo letters, digits, "_", "-", "." (not "." or "..").
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_][\w.-]{0,99}$/;

// Are the micro-silences of this input logged? Its own choice wins, otherwise the one in General.
export const microSilencesOn = (settings, input) => {
  const own = input?.microSilences;
  return own === 'on' ? true : own === 'off' ? false : settings?.general?.microSilences !== false;
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(base, patch) {
  if (!isObj(base) || !isObj(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const k of Object.keys(patch)) out[k] = isObj(base[k]) && isObj(patch[k]) ? deepMerge(base[k], patch[k]) : patch[k];
  return out;
}

const clamp = (v, lo, hi, dflt) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

// Settings of versions that had a single input ("input" + "detection") become one entry of "inputs".
function migrateLegacy(raw) {
  if (!raw || Array.isArray(raw.inputs) || !isObj(raw.input)) return raw;
  const { input, detection, ...rest } = raw;
  const configured = input.type === 'stream' ? !!input.streamUrl : true;
  return { ...rest, inputs: configured ? [{ ...input, thresholdDb: detection?.thresholdDb, minSilenceSec: detection?.minSilenceSec }] : [] };
}

function sanitizeInput(raw, usedIds) {
  const d = DEFAULT_INPUT;
  const i = { ...d, ...(isObj(raw) ? raw : {}) };
  i.type = ['device', 'snmp'].includes(i.type) ? i.type : 'stream';
  let id = String(i.id || '');
  if (!/^[\w-]{1,64}$/.test(id) || usedIds.has(id)) id = randomUUID();
  usedIds.add(id);
  i.id = id;
  i.name = String(i.name || '').trim().slice(0, 60);
  i.deviceId = String(i.deviceId || '');
  i.deviceLabel = String(i.deviceLabel || '').slice(0, 200);
  i.logo = typeof i.logo === 'string' && /^[\w-]{1,64}$/.test(i.logo) ? i.logo : '';
  i.channelPair = Math.round(clamp(i.channelPair, 0, 7, 0));
  i.channelMono = Math.round(clamp(i.channelMono, 0, 16, 0));
  i.streamUrl = String(i.streamUrl || '').trim().slice(0, 2000);
  i.thresholdDb = clamp(i.thresholdDb, -90, -10, d.thresholdDb);
  i.minSilenceSec = Math.round(clamp(i.minSilenceSec, 1, 3600, d.minSilenceSec));
  i.yellowDelaySec = Math.round(clamp(i.yellowDelaySec, 0, 60, d.yellowDelaySec) * 10) / 10;
  const fz = Number(i.frozenSec);
  i.frozenSec = Number.isFinite(fz) && fz > 0 ? Math.round(clamp(fz, 10, 3600, 60)) : 0;
  i.frozenToleranceDb = Math.round(clamp(i.frozenToleranceDb, 0.1, 6, d.frozenToleranceDb) * 10) / 10;
  i.microSilences = ['default', 'on', 'off'].includes(i.microSilences) ? i.microSilences : d.microSilences;
  i.alerts = ['on', 'off', 'indicator'].includes(i.alerts) ? i.alerts : 'on';
  i.indicatorCounts = i.alerts === 'indicator' && i.indicatorCounts === true;
  i.nowPlaying = i.type === 'stream' && i.nowPlaying === true;
  i.snmpOid = i.type === 'snmp' && isValidOid(i.snmpOid) ? cleanOid(i.snmpOid) : '';
  i.snmpNormal = i.type === 'snmp' && parseNormal(i.snmpNormal) ? parseNormal(i.snmpNormal).join(', ') : d.snmpNormal;
  i.snmpPollSec = Math.round(clamp(i.snmpPollSec, 1, 600, d.snmpPollSec));
  i.snmpLabels = i.type === 'snmp' ? formatLabels(i.snmpLabels) : '';
  // a DEVA input saved before the names existed (the key is not there at all) gets the names of the DEVA once; an empty one that the user chose stays empty
  if (i.type === 'snmp' && i.snmpOid === DEVA_OID && !(isObj(raw) && 'snmpLabels' in raw)) i.snmpLabels = DEVA_LABELS;
  if (i.type === 'snmp') {
    // an SNMP input has no audio: no yellow delay, no frozen audio, no micro-silences; only the time before the alarm counts
    if (!parseSnmpAddress(i.streamUrl)) i.streamUrl = '';
    i.yellowDelaySec = 0;
    i.frozenSec = 0;
    i.microSilences = 'off';
    if (i.alerts === 'indicator') i.alerts = 'on'; // "audio yes / no" means nothing for a device
    i.indicatorCounts = false;
  } else if (i.type === 'stream' || i.type === 'device') {
    if (/^snmp:/i.test(i.streamUrl)) i.streamUrl = '';
  }
  i.schedule = sanitizeSchedule(i.schedule, { thresholdDb: i.thresholdDb, minSilenceSec: i.minSilenceSec });
  i.enabled = i.enabled !== false;
  return Object.fromEntries(Object.keys(d).map((k) => [k, i[k]]));
}

function sanitizeTemplates(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  for (const kind of TEMPLATE_KINDS) {
    const t = raw[kind];
    if (!isObj(t)) continue;
    const subject = String(t.subject ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, TEMPLATE_LIMITS.subject); // a subject is one line
    const body = String(t.body ?? '').replace(/\r\n?/g, '\n').trim().slice(0, TEMPLATE_LIMITS.body);
    if (subject || body) out[kind] = { subject, body };
  }
  return out;
}

// Keeps stored values inside what the rest of the app can handle (also for hand-edited files).
export function sanitizeSettings(s) {
  const d = DEFAULT_SETTINGS;
  const out = deepMerge(structuredClone(d), migrateLegacy(s) || {});
  if (!['en', 'it', 'es'].includes(out.language)) out.language = d.language;
  if (!['dark', 'light', 'auto'].includes(out.theme)) out.theme = d.theme;
  if (!['wall', 'always', 'off'].includes(out.display.edgeGlow)) out.display.edgeGlow = d.display.edgeGlow;
  out.closeHintHidden = !!out.closeHintHidden;
  out.display.startInWall = !!out.display.startInWall;
  if (!['auto', 'xlarge', 'large', 'medium', 'small'].includes(out.display.wallNameSize)) out.display.wallNameSize = d.display.wallNameSize;
  if (!['small', 'medium', 'large', 'faded'].includes(out.display.wallLogo)) out.display.wallLogo = d.display.wallLogo;
  out.display.wallLogoOpacity = Math.round(clamp(out.display.wallLogoOpacity, 0.05, 0.5, d.display.wallLogoOpacity) * 100) / 100;
  if (!['max', 'large', 'normal'].includes(out.display.wallClock)) out.display.wallClock = d.display.wallClock;
  if (!['inputs', 'stations'].includes(out.display.view)) out.display.view = d.display.view;
  out.display.wallFocusSec = sanitizeFocusSeconds(out.display.wallFocusSec);
  const sn = isObj(out.snmp) ? out.snmp : {};
  out.snmp = { traps: sn.traps !== false, trapPort: Math.round(clamp(sn.trapPort, 1, 65535, DEFAULT_TRAP_PORT)) };
  out.installationName = String(out.installationName || '').trim().slice(0, 60);
  const used = new Set();
  out.inputs = (Array.isArray(out.inputs) ? out.inputs : []).slice(0, MAX_INPUTS).map((raw) => sanitizeInput(raw, used));
  // stations: a station has a name, a logo and the streams that point to it; an input of a station that does not exist is free again
  const stationIds = new Set();
  out.stations = (Array.isArray(out.stations) ? out.stations : []).slice(0, MAX_STATIONS).map((raw) => {
    const st = isObj(raw) ? raw : {};
    let id = String(st.id || '');
    if (!/^[\w-]{1,64}$/.test(id) || stationIds.has(id)) id = randomUUID();
    stationIds.add(id);
    return {
      id,
      name: String(st.name || '').trim().slice(0, 60),
      logo: typeof st.logo === 'string' && /^[\w-]{1,64}$/.test(st.logo) ? st.logo : '',
      featured: typeof st.featured === 'string' ? st.featured.slice(0, 64) : '',
      color: isColor(st.color) ? st.color.toLowerCase() : ''
    };
  });
  assignColors(out.stations);
  for (const i of out.inputs) i.stationId = typeof i.stationId === 'string' && stationIds.has(i.stationId) ? i.stationId : '';
  for (const st of out.stations) if (!out.inputs.some((i) => i.id === st.featured && i.stationId === st.id)) st.featured = ''; // the one shown must be one of its streams
  out.notifications.reminderMin = Math.round(clamp(out.notifications.reminderMin, 0, 1440, 0));
  out.notifications.sound.enabled = !!out.notifications.sound.enabled;
  out.notifications.sound.volume = Math.round(clamp(out.notifications.sound.volume, 0.05, 1, 0.6) * 100) / 100;
  out.notifications.sound.continuousMin = Math.round(clamp(out.notifications.sound.continuousMin, 0, 1440, 0));
  out.notifications.sound.repeatMin = Math.round(clamp(out.notifications.sound.repeatMin, 0, 1440, 10));
  out.notifications.sound.shortcut = /^[A-Za-z0-9+_ -]{1,40}$/.test(String(out.notifications.sound.shortcut || '').trim()) ? String(out.notifications.sound.shortcut).trim() : ''; // an Electron accelerator such as Ctrl+Alt+M
  out.heartbeat.enabled = !!out.heartbeat.enabled;
  out.heartbeat.url = String(out.heartbeat.url || '').trim().slice(0, 2000);
  out.heartbeat.intervalMin = Math.round(clamp(out.heartbeat.intervalMin, 1, 60, 5));
  const em = out.notifications.email;
  em.port = Math.round(clamp(em.port, 1, 65535, 587));
  em.secure = !!em.secure;
  // settings of versions up to 26.10.1 had one text field "to": it becomes the list of recipients
  em.recipients = parseAddresses([...(Array.isArray(em.recipients) ? em.recipients : [em.recipients]), em.to]).valid;
  delete em.to;
  out.notifications.updateAlert = out.notifications.updateAlert !== false;
  out.notifications.telegram.commands = out.notifications.telegram.commands === true;
  const rec = Array.isArray(out.notifications.telegram.recipients) ? out.notifications.telegram.recipients : [];
  out.notifications.telegram.recipients = rec
    .map((r) => ({ chatId: String(r?.chatId ?? '').trim(), note: String(r?.note ?? '').trim().slice(0, 80) }))
    .filter((r) => r.chatId)
    .slice(0, 20);
  const wh = out.notifications.webhook;
  wh.enabled = !!wh.enabled;
  wh.url = String(wh.url || '').trim().slice(0, 2000);
  wh.method = wh.method === 'GET' ? 'GET' : 'POST';
  wh.authHeader = String(wh.authHeader || '').trim().slice(0, 500);
  const gr = out.notifications.grouping;
  gr.enabled = gr.enabled !== false;
  gr.windowSec = Math.round(clamp(gr.windowSec, 10, 600, 60));
  gr.firstNow = gr.firstNow !== false;
  out.notifications.templates = sanitizeTemplates(out.notifications.templates);
  out.general.retentionDays = Math.round(clamp(out.general.retentionDays, 30, 3650, 365));
  out.general.microSilences = out.general.microSilences !== false;
  out.general.microRetentionDays = Math.round(clamp(out.general.microRetentionDays, 1, 365, 30));
  const us = isObj(out.updateState) ? out.updateState : {};
  const lc = isObj(us.lastCheck) && Number.isFinite(us.lastCheck.at) ? { at: us.lastCheck.at, ok: !!us.lastCheck.ok, error: String(us.lastCheck.error || '').slice(0, 300) } : null;
  out.updateState = { skipVersion: String(us.skipVersion || '').slice(0, 40), remindUntil: Number.isFinite(us.remindUntil) ? us.remindUntil : 0, lastCheck: lc };
  out.engineIntroSeen = out.engineIntroSeen === true;
  out.lastSeenVersion = String(out.lastSeenVersion || '').slice(0, 40);
  const w = isObj(out.window) ? out.window : {};
  const hasPos = Number.isFinite(w.x) && Number.isFinite(w.y);
  out.window = { x: hasPos ? Math.round(w.x) : null, y: hasPos ? Math.round(w.y) : null, width: Math.round(clamp(w.width, 760, 8000, 1180)), height: Math.round(clamp(w.height, 560, 8000, 780)), maximized: !!w.maximized, compact: !!w.compact, alwaysOnTop: !!w.alwaysOnTop, hideMenuBar: !!w.hideMenuBar };
  const cw = isObj(out.compactWindow) ? out.compactWindow : {};
  const cPos = Number.isFinite(cw.x) && Number.isFinite(cw.y);
  out.compactWindow = { x: cPos ? Math.round(cw.x) : null, y: cPos ? Math.round(cw.y) : null, width: Math.round(clamp(cw.width, COMPACT_MIN.width, 8000, 380)), height: Number(cw.height) > 0 ? Math.round(clamp(cw.height, COMPACT_MIN.height, 8000, COMPACT_MIN.height)) : 0 };
  if (!REPO_RE.test(out.general.updateRepo || '')) out.general.updateRepo = d.general.updateRepo;
  delete out.input;
  delete out.detection;
  return out;
}

// Windows can refuse the rename (EPERM, EBUSY, EACCES) for a moment when an antivirus, an indexer or a sync tool holds the
// file, even if the user has full rights on the folder. Saving must never throw out of a timer: it retries, then writes
// the file directly, and if that fails too it keeps the data in memory and tries again later.
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no wait available: retry at once */
  }
};

export function createStore({ file, seal = (v) => v, open = (v) => v, now = Date.now, fsApi = fs, onError = () => {}, retryLaterMs = 5000, renameTries = 5, renameWaitMs = 40 } = {}) {
  let data = load();
  let timer = null;

  function empty() {
    return { settings: structuredClone(DEFAULT_SETTINGS), events: [], meta: { lastHeartbeat: null, cleanExit: true } };
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const d = empty();
      d.settings = sanitizeSettings(mapSecrets(raw.settings || {}, open));
      d.events = Array.isArray(raw.events) ? raw.events.filter((e) => e && typeof e.start === 'number') : [];
      d.meta = { ...d.meta, ...(isObj(raw.meta) ? raw.meta : {}) };
      return d;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // unreadable or corrupt: keep the file for inspection instead of silently overwriting it
        try {
          fs.renameSync(file, `${file}.corrupt-${now()}`);
        } catch {
          /* ignore */
        }
      }
      return empty();
    }
  }

  function renameWithRetry(tmp) {
    let last;
    for (let i = 0; i < renameTries; i++) {
      try {
        fsApi.renameSync(tmp, file);
        return;
      } catch (err) {
        last = err;
        if (!RETRY_CODES.has(err.code)) throw err;
        if (i < renameTries - 1) sleepSync(renameWaitMs * (i + 1));
      }
    }
    throw last;
  }

  // Returns true when the data is on disk. It never throws.
  function writeNow() {
    clearTimeout(timer);
    timer = null;
    const tmp = `${file}.tmp`;
    try {
      fsApi.mkdirSync(path.dirname(file), { recursive: true });
      const out = { version: 1, settings: mapSecrets(data.settings, seal), events: data.events, meta: data.meta };
      const json = JSON.stringify(out);
      fsApi.writeFileSync(tmp, json, { mode: 0o600 });
      try {
        renameWithRetry(tmp);
      } catch (err) {
        if (!RETRY_CODES.has(err.code)) throw err;
        fsApi.writeFileSync(file, json, { mode: 0o600 }); // the rename is refused: write over the file
        try {
          fsApi.unlinkSync(tmp);
        } catch {
          /* the temporary file stays, the next save overwrites it */
        }
      }
      return true;
    } catch (err) {
      try {
        onError(err);
      } catch {
        /* ignore */
      }
      timer = setTimeout(writeNow, retryLaterMs); // the data stays in memory: try again later
      if (timer.unref) timer.unref();
      return false;
    }
  }

  function schedule() {
    if (!timer) timer = setTimeout(writeNow, 300);
  }

  return {
    getSettings: () => structuredClone(data.settings),
    updateSettings(patch) {
      data.settings = sanitizeSettings(deepMerge(data.settings, patch));
      schedule();
      return structuredClone(data.settings);
    },
    getMeta: () => ({ ...data.meta }),
    setMeta(patch) {
      data.meta = { ...data.meta, ...patch };
      schedule();
    },
    listEvents: () => data.events.map((e) => ({ ...e })),
    addEvent(ev) {
      const e = { id: randomUUID(), ...ev };
      data.events.push(e);
      schedule();
      return e;
    },
    updateEvent(id, patch) {
      const e = data.events.find((x) => x.id === id);
      if (!e) return null;
      Object.assign(e, patch);
      schedule();
      return { ...e };
    },
    clearEvents() {
      data.events = [];
      schedule();
    },
    // retentionDays: alarms, gaps and pauses. Micro-silences (kind 'blip') are many and small: they are kept for
    // `blipDays` and never more than `blipMax` of them (the oldest go first).
    pruneEvents(retentionDays, { blipDays = 30, blipMax = 5000 } = {}) {
      const t = now();
      const cutoff = t - retentionDays * 86_400_000;
      const blipCutoff = t - blipDays * 86_400_000;
      const before = data.events.length;
      data.events = data.events.filter((e) => (e.end ?? e.start) >= (e.kind === 'blip' ? blipCutoff : cutoff));
      const blips = data.events.filter((e) => e.kind === 'blip');
      if (blips.length > blipMax) {
        const drop = new Set(blips.sort((a, b) => a.start - b.start).slice(0, blips.length - blipMax));
        data.events = data.events.filter((e) => !drop.has(e));
      }
      if (data.events.length !== before) schedule();
      return before - data.events.length;
    },
    flush: writeNow
  };
}
