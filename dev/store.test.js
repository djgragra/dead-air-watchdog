import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, sanitizeSettings, deepMerge, DEFAULT_SETTINGS, MAX_INPUTS } from '../src/store.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daw-')), 'data.json');
const seal = (v) => 'enc:v1:' + Buffer.from(v).toString('base64');
const open = (v) => (v.startsWith('enc:v1:') ? Buffer.from(v.slice(7), 'base64').toString() : v);

test('defaults: English, dark theme, nothing enabled', () => {
  const s = createStore({ file: tmp() }).getSettings();
  assert.equal(s.language, 'en');
  assert.equal(s.theme, 'dark');
  assert.equal(s.notifications.email.enabled, false);
  assert.equal(s.notifications.telegram.enabled, false);
  assert.equal(s.notifications.telegram.botToken, '');
});

test('secrets are written sealed and read back in clear', () => {
  const file = tmp();
  const st = createStore({ file, seal, open });
  st.updateSettings({ notifications: { telegram: { botToken: 'PLACEHOLDER-TOKEN' }, email: { pass: 'PLACEHOLDER-PASS' } }, heartbeat: { url: 'https://ping.example.org/PLACEHOLDER-HB' }, inputs: [{ id: 'x1', type: 'stream', streamUrl: 'http://u:p@example.org/live' }] });
  st.flush();
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('PLACEHOLDER-TOKEN') && !raw.includes('PLACEHOLDER-PASS') && !raw.includes('u:p@') && !raw.includes('PLACEHOLDER-HB'));
  const again = createStore({ file, seal, open }).getSettings();
  assert.equal(again.notifications.telegram.botToken, 'PLACEHOLDER-TOKEN');
  assert.equal(again.notifications.email.pass, 'PLACEHOLDER-PASS');
  assert.equal(again.inputs[0].streamUrl, 'http://u:p@example.org/live');
  assert.equal(again.heartbeat.url, 'https://ping.example.org/PLACEHOLDER-HB');
});

test('sanitize clamps numbers and rejects unknown enum values', () => {
  const s = sanitizeSettings({ language: 'fr', theme: 'pink', inputs: [{ type: 'stream', thresholdDb: 5, minSilenceSec: 0 }], notifications: { reminderMin: -3, email: { port: 99999 } }, general: { retentionDays: 1, updateRepo: '../evil' } });
  assert.equal(s.language, 'en');
  assert.equal(s.theme, 'dark');
  assert.equal(s.inputs[0].thresholdDb, -10);
  assert.equal(s.inputs[0].minSilenceSec, 1);
  assert.equal(s.notifications.reminderMin, 0);
  assert.equal(s.notifications.email.port, 65535);
  assert.equal(s.general.retentionDays, 30);
  assert.equal(s.general.updateRepo, DEFAULT_SETTINGS.general.updateRepo);
});

test('telegram recipients are normalised', () => {
  const s = sanitizeSettings({ notifications: { telegram: { recipients: [{ chatId: ' 123 ', note: 'x' }, { chatId: '' }, null] } } });
  assert.deepEqual(s.notifications.telegram.recipients, [{ chatId: '123', note: 'x' }]);
});

test('deepMerge replaces arrays and merges objects', () => {
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 }, r: [1, 2] }, { a: { b: 9 }, r: [3] }), { a: { b: 9, c: 2 }, r: [3] });
});

test('events: add, update, prune, clear; survive a reload', () => {
  const file = tmp();
  let t = 1_000_000_000_000;
  const st = createStore({ file, now: () => t });
  const a = st.addEvent({ kind: 'dead-air', cause: 'silence', start: t - 400 * 86_400_000, end: t - 400 * 86_400_000 + 5000 });
  const b = st.addEvent({ kind: 'dead-air', cause: 'silence', start: t - 1000, end: null });
  st.updateEvent(b.id, { end: t });
  assert.equal(st.pruneEvents(365), 1);
  st.flush();
  const again = createStore({ file }).listEvents();
  assert.equal(again.length, 1);
  assert.equal(again[0].id, b.id);
  assert.equal(again[0].end, t);
  assert.notEqual(a.id, b.id);
  st.clearEvents();
  assert.equal(st.listEvents().length, 0);
});

test('a corrupt file is kept aside and replaced by defaults', () => {
  const file = tmp();
  fs.writeFileSync(file, '{not json');
  const st = createStore({ file });
  assert.equal(st.getSettings().language, 'en');
  assert.ok(fs.readdirSync(path.dirname(file)).some((f) => f.includes('.corrupt-')));
});

test('inputs: ids, several sound cards, limit of 32, names and defaults', () => {
  const dev = (n) => ({ type: 'device', name: n });
  const s = sanitizeSettings({ inputs: [{ id: 'dup', type: 'stream', name: '  Main  ' }, { id: 'dup', type: 'stream' }, dev('card 1'), dev('card 2'), { type: 'weird' }] });
  assert.equal(s.inputs.length, 5, 'both sound cards kept');
  assert.equal(new Set(s.inputs.map((i) => i.id)).size, 5, 'ids made unique');
  assert.equal(s.inputs[0].name, 'Main');
  assert.equal(s.inputs.filter((i) => i.type === 'device').length, 2);
  assert.equal(s.inputs[4].type, 'stream', 'unknown type becomes stream');
  assert.equal(s.inputs[0].thresholdDb, -50);
  assert.equal(s.inputs[0].minSilenceSec, 30);
  const many = sanitizeSettings({ inputs: Array.from({ length: 50 }, () => ({ type: 'stream' })) });
  assert.equal(many.inputs.length, MAX_INPUTS);
});

test('inputs: sound cards and streams share the one limit of 32; one device can serve several pairs', () => {
  const mixed = sanitizeSettings({ inputs: Array.from({ length: 40 }, (_, n) => (n % 2 ? { type: 'stream' } : { type: 'device', deviceId: 'card-' + (n % 8), channelPair: (n >> 3) % 4 })) });
  assert.equal(mixed.inputs.length, MAX_INPUTS);
  assert.equal(mixed.inputs.filter((i) => i.type === 'device').length, 16);
  const sameCard = sanitizeSettings({ inputs: [0, 1, 2, 3].map((p) => ({ type: 'device', deviceId: 'dante', deviceLabel: 'Dante Virtual Soundcard', channelPair: p })) });
  assert.deepEqual(sameCard.inputs.map((i) => i.channelPair), [0, 1, 2, 3]);
  assert.deepEqual(new Set(sameCard.inputs.map((i) => i.deviceId)), new Set(['dante']));
  const eight = sanitizeSettings({ inputs: Array.from({ length: 8 }, (_, n) => ({ type: 'device', deviceId: 'usb-' + n })) });
  assert.equal(eight.inputs.length, 8);
});

test('settings of the single-input versions are migrated to one input', () => {
  const s = sanitizeSettings({ input: { type: 'stream', streamUrl: 'http://x.example.org/live' }, detection: { thresholdDb: -42, minSilenceSec: 15 } });
  assert.equal(s.inputs.length, 1);
  assert.equal(s.inputs[0].streamUrl, 'http://x.example.org/live');
  assert.equal(s.inputs[0].thresholdDb, -42);
  assert.equal(s.inputs[0].minSilenceSec, 15);
  assert.equal(s.input, undefined);
  assert.equal(sanitizeSettings({ input: { type: 'stream', streamUrl: '' } }).inputs.length, 0);
});

test('display settings are validated', () => {
  assert.equal(sanitizeSettings({ display: { edgeGlow: 'nope', startInWall: 1 } }).display.edgeGlow, 'wall');
  assert.equal(sanitizeSettings({ display: { edgeGlow: 'always', startInWall: 1 } }).display.startInWall, true);
});

test('wall display name size: default automatic, only the known values are kept', () => {
  assert.equal(sanitizeSettings({}).display.wallNameSize, 'auto');
  for (const v of ['auto', 'large', 'medium', 'small']) assert.equal(sanitizeSettings({ display: { wallNameSize: v } }).display.wallNameSize, v);
  assert.equal(sanitizeSettings({ display: { wallNameSize: 'huge' } }).display.wallNameSize, 'auto');
});

test('inputs: new options have defaults (yellow after 2 s, frozen audio off, no monitoring hours) and stay inside their limits', () => {
  const s = sanitizeSettings({ inputs: [{ type: 'stream', streamUrl: 'http://a.example.org/x' }] });
  const i = s.inputs[0];
  assert.equal(i.yellowDelaySec, 2);
  assert.equal(i.frozenSec, 0);
  assert.equal(i.frozenToleranceDb, 1);
  assert.deepEqual(i.schedule, { enabled: false, rules: [] });
  const w = sanitizeSettings({ inputs: [{ type: 'stream', streamUrl: 'http://a.example.org/x', yellowDelaySec: 999, frozenSec: 3, frozenToleranceDb: 50, schedule: { enabled: true, rules: [{ days: [6], from: '22:30', to: '06:15' }] } }] }).inputs[0];
  assert.equal(w.yellowDelaySec, 60);
  assert.equal(w.frozenSec, 10, 'a frozen-audio time that is on is at least 10 s');
  assert.equal(w.frozenToleranceDb, 6);
  assert.deepEqual(w.schedule.rules[0].days, [6]);
  assert.equal(sanitizeSettings({ inputs: [{ type: 'stream', streamUrl: 'http://a.example.org/x', yellowDelaySec: 0, frozenSec: 'x' }] }).inputs[0].yellowDelaySec, 0);
});

test('26.11.2: channelMono is kept between 0 and 16; old settings without it mean a pair (0)', () => {
  const st = createStore({ file: tmp() });
  st.updateSettings({ inputs: [{ id: 'a', type: 'device', channelMono: 5 }, { id: 'b', type: 'device', channelMono: 99 }, { id: 'c', type: 'device' }, { id: 'd', type: 'device', channelPair: 7 }] });
  const [a, b, c, d] = st.getSettings().inputs;
  assert.equal(d.channelPair, 7, 'pair 15-16 is kept');
  assert.equal(a.channelMono, 5);
  assert.equal(b.channelMono, 16);
  assert.equal(c.channelMono, 0);
});

test('the logo reference of an input: a valid id is kept, anything else is none', () => {
  const s = sanitizeSettings({ inputs: [{ id: 'a', type: 'stream', logo: 'lg0123456789ab' }, { id: 'b', type: 'stream', logo: '../../evil' }, { id: 'c', type: 'stream' }, { id: 'd', type: 'stream', logo: 42 }] });
  assert.deepEqual(s.inputs.map((i) => i.logo), ['lg0123456789ab', '', '', '']);
});

// ---- saving survives a refused rename (Windows: antivirus, sync tools; reported by Randy) ----
function refusingFs(failures, code = 'EPERM') {
  let left = failures;
  return {
    ...fs,
    renameSync(a, b) {
      if (left-- > 0) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      return fs.renameSync(a, b);
    }
  };
}

test('a refused rename is retried and the file is saved', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daw-r-')), 'd.json');
  const errors = [];
  const store = createStore({ file, fsApi: refusingFs(2), onError: (e) => errors.push(e), renameWaitMs: 1 });
  store.updateSettings({ language: 'it' });
  assert.equal(store.flush(), true);
  assert.equal(errors.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.language, 'it');
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('a rename that stays refused falls back to writing the file directly, without throwing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daw-r-')), 'd.json');
  const store = createStore({ file, fsApi: refusingFs(1000), renameWaitMs: 1, renameTries: 3 });
  store.updateSettings({ language: 'es' });
  assert.doesNotThrow(() => store.flush());
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.language, 'es');
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('when nothing can be written the error is reported, nothing throws, and the next save works', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daw-r-')), 'd.json');
  let broken = true;
  const fsApi = { ...fs, writeFileSync: (...a) => (broken ? (() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); })() : fs.writeFileSync(...a)) };
  const errors = [];
  const store = createStore({ file, fsApi, onError: (e) => errors.push(e), retryLaterMs: 1_000_000 });
  store.updateSettings({ language: 'it' });
  assert.doesNotThrow(() => store.flush());
  assert.equal(store.flush(), false);
  assert.equal(errors.length, 2);
  assert.equal(store.getSettings().language, 'it'); // still in memory
  broken = false;
  assert.equal(store.flush(), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).settings.language, 'it');
});

test('an error that is not a permission error is reported too and never thrown', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'daw-r-')), 'd.json');
  const errors = [];
  const store = createStore({ file, fsApi: refusingFs(1, 'ENOSPC'), onError: (e) => errors.push(e.code), retryLaterMs: 1_000_000 });
  assert.doesNotThrow(() => store.flush());
  assert.deepEqual(errors, ['ENOSPC']);
});
