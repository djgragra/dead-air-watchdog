// Wall display, view by station: the focus on one station. A click on a station tile shows only the streams of that
// station under a header (the summary tile is not repeated), and the other stations shrink to a row of chips at the
// bottom, so that a problem elsewhere is never hidden. Pure: no DOM; the window gives it the items of the view
// (`viewItems` in ./stations.js) and the clock.

// Choices of "Back to all stations after" (seconds; 0 = never).
export const FOCUS_SECONDS = [0, 30, 60, 120, 300];
export const DEFAULT_FOCUS_SECONDS = 60;

// What the wall draws. Returns { focus, left } where `focus` is the station id that stays in focus (or '' for the full view)
// and `left` says why the focus ended: 'gone' (that station no longer exists or has no streams) or 'alarm' (another station or
// input is in dead air: the full view shows it at once). `stateOf(id)` = the state of an input.
export function resolveFocus(items, focusId, stateOf) {
  if (!focusId) return { focus: '', left: '' };
  const own = items.find((it) => it.kind === 'station' && it.station.id === focusId);
  if (!own) return { focus: '', left: 'gone' };
  for (const it of items) {
    if (it === own) continue;
    const bad = it.kind === 'station' ? it.agg.counts.alarm > 0 : stateOf(it.input.id) === 'alarm';
    if (bad) return { focus: '', left: 'alarm' };
  }
  return { focus: focusId, left: '' };
}

// The chips of the row at the bottom: every station and every input that is not the one in focus, in the order of the view.
// { kind: 'station'|'input', id, name, state, station?, input? }
export function chipsOf(items, focusId) {
  const out = [];
  for (const it of items) {
    if (it.kind === 'station') {
      if (it.station.id === focusId) continue;
      out.push({ kind: 'station', id: it.station.id, name: it.station.name || '', state: it.agg.state, station: it.station });
    } else {
      out.push({ kind: 'input', id: it.input.id, name: it.input.name || '', state: it.input.state || 'idle', input: it.input });
    }
  }
  return out;
}

// Has the focus been left alone for long enough? `since` and `now` in ms; `seconds` 0 = never.
export const focusExpired = (since, now, seconds) => seconds > 0 && since > 0 && now - since >= seconds * 1000;

export function sanitizeFocusSeconds(v) {
  const n = Number(v);
  return FOCUS_SECONDS.includes(n) ? n : DEFAULT_FOCUS_SECONDS;
}
