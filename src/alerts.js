/** Alert rules. The server is the single source of truth for alerts. */

export function classify(t, { hr, spo2, g }) {
  const sev = (v, warnLo, critLo, warnHi, critHi) =>
    (v < critLo || v > critHi) ? 'critical' : (v < warnLo || v > warnHi) ? 'warning' : 'normal';
  return {
    hr: sev(hr, t.hrWarnLow, t.hrCritLow, t.hrWarnHigh, t.hrCritHigh),
    spo2: spo2 < t.spo2Crit ? 'critical' : spo2 < t.spo2Warn ? 'warning' : 'normal',
    g: g == null ? null : g >= t.gCrit ? 'critical' : g >= t.gWarn ? 'warning' : 'normal',
  };
}

function setAlert(repo, deviceId, key, severity, message, now) {
  const cur = repo.getActive(deviceId, key);
  const log = (sev, event, msg) => {
    repo.insertEvent(deviceId, now, sev, event, key, msg);
    return { ts: now, severity: sev, event, key, message: msg };
  };
  if (!severity) {
    if (!cur) return null;
    repo.deleteActive(deviceId, key);
    return log(cur.severity, 'resolved', cur.message);
  }
  if (!cur) {
    repo.insertActive(deviceId, key, severity, message, now);
    return log(severity, 'raised', message);
  }
  if (cur.severity !== severity) {
    const worse = severity === 'critical';
    repo.updateActive(deviceId, key, severity, message, worse ? 0 : cur.acked);
    return log(severity, worse ? 'escalated' : 'eased', message);
  }
  if (cur.message !== message) repo.updateActiveMessage(deviceId, key, message);
  return null;
}

/** Evaluate one reading; returns the list of alert events it caused. */
export function evaluateReading(repo, t, deviceId, r, now) {
  const c = classify(t, r);
  const events = [];
  const push = (e) => { if (e) events.push(e); };

  push(setAlert(repo, deviceId, 'hr', c.hr === 'normal' ? null : c.hr,
    `Heart rate ${r.hr} BPM is ${r.hr < t.hrWarnLow ? 'low' : 'high'}`, now));
  push(setAlert(repo, deviceId, 'spo2', c.spo2 === 'normal' ? null : c.spo2,
    `SpO2 ${r.spo2}% is below ${c.spo2 === 'critical' ? t.spo2Crit : t.spo2Warn}%`, now));
  if (c.g !== null) {
    push(setAlert(repo, deviceId, 'g', c.g === 'normal' ? null : c.g,
      `Gravity load ${r.g.toFixed(1)} g is above ${c.g === 'critical' ? t.gCrit : t.gWarn} g`, now));
  }
  push(setAlert(repo, deviceId, 'stale', null, '', now));
  return events;
}

export function raiseStale(repo, deviceId, seconds, now) {
  return setAlert(repo, deviceId, 'stale', 'warning', `No readings from the suit for over ${seconds} seconds`, now);
}

export const ALERT_KEYS = ['hr', 'spo2', 'g', 'stale'];
