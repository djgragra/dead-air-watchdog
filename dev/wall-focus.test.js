import test from 'node:test';
import assert from 'node:assert/strict';
import { viewItems } from '../src/core/stations.js';
import { resolveFocus, chipsOf, focusExpired, sanitizeFocusSeconds, FOCUS_SECONDS } from '../src/core/wall-focus.js';
import { sanitizeSettings } from '../src/store.js';

const stations = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }];
const inputs = [
  { id: 'a1', name: 'A1', stationId: 'a' }, { id: 'a2', name: 'A2', stationId: 'a' },
  { id: 'b1', name: 'B1', stationId: 'b' }, { id: 'p1', name: 'Podcast', state: 'ok' }
];
const items = (states = {}) => viewItems(stations, inputs, (id) => states[id] || 'ok', {});

test('wall focus: stays while everything else is fine', () => {
  assert.deepEqual(resolveFocus(items(), 'a', () => 'ok'), { focus: 'a', left: '' });
  assert.deepEqual(resolveFocus(items(), '', () => 'ok'), { focus: '', left: '' });
});

test('wall focus: a dead air on another station or on a free input ends it; one in the station itself does not', () => {
  assert.deepEqual(resolveFocus(items({ b1: 'alarm' }), 'a', (id) => ({ b1: 'alarm' })[id] || 'ok'), { focus: '', left: 'alarm' });
  assert.deepEqual(resolveFocus(items(), 'a', (id) => (id === 'p1' ? 'alarm' : 'ok')), { focus: '', left: 'alarm' });
  assert.deepEqual(resolveFocus(items({ a2: 'alarm' }), 'a', () => 'ok'), { focus: 'a', left: '' });
});

test('wall focus: yellow elsewhere does not end it; a station that is gone does', () => {
  assert.equal(resolveFocus(items({ b1: 'counting' }), 'a', () => 'ok').focus, 'a');
  assert.deepEqual(resolveFocus(items(), 'zzz', () => 'ok'), { focus: '', left: 'gone' });
});

test('wall focus: the chips are every other station and input, in the order of the view', () => {
  const chips = chipsOf(items({ b1: 'counting' }), 'a');
  assert.deepEqual(chips.map((c) => `${c.kind}:${c.id}:${c.state}`), ['station:b:counting', 'input:p1:ok']);
  assert.deepEqual(chipsOf(items(), '').map((c) => c.id), ['a', 'b', 'p1']);
});

test('wall focus: goes back after the chosen time, never with 0', () => {
  assert.equal(focusExpired(1000, 1000 + 59_999, 60), false);
  assert.equal(focusExpired(1000, 1000 + 60_000, 60), true);
  assert.equal(focusExpired(1000, 1000 + 99_999_999, 0), false);
  assert.equal(focusExpired(0, 99_999_999, 60), false); // no focus
});

test('wall focus: the setting keeps to the choices, 60 s by default', () => {
  assert.equal(sanitizeSettings({}).display.wallFocusSec, 60);
  for (const n of FOCUS_SECONDS) assert.equal(sanitizeSettings({ display: { wallFocusSec: n } }).display.wallFocusSec, n);
  assert.equal(sanitizeSettings({ display: { wallFocusSec: 7 } }).display.wallFocusSec, 60);
  assert.equal(sanitizeFocusSeconds('x'), 60);
});
