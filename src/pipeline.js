import { classify, evaluateReading, raiseStale } from './alerts.js';

/** Every reading, whether from an ESP32, ThingSpeak or the demo, goes through here. */
export function createPipeline({ repo, bus, config }) {
  const alertJson = (a) => ({ key: a.key, severity: a.severity, message: a.message, since: a.since, acked: !!a.acked });

  const readingJson = (r) => ({
    ts: r.ts, heartRate: r.hr, spo2: r.spo2, gravity: r.g ?? null,
    status: classify(config.thresholds, { hr: r.hr, spo2: r.spo2, g: r.g ?? null }),
  });

  function publishAlerts(deviceId, events = []) {
    bus.publish(deviceId, 'alerts', { active: repo.listActive(deviceId).map(alertJson), events });
  }

  function ingest(device, { ts, hr, spo2, g }, { evaluate = true, publish = true } = {}) {
    const gv = g == null ? null : g;
    repo.insertReading(device.id, ts, hr, spo2, gv);
    repo.touchDevice(device.id, ts);
    if (!evaluate) return [];
    const events = evaluateReading(repo, config.thresholds, device.id, { hr, spo2, g: gv }, Date.now());
    if (publish) {
      bus.publish(device.id, 'reading', readingJson({ ts, hr, spo2, g: gv }));
      if (events.length) publishAlerts(device.id, events);
    }
    return events;
  }

  function checkStale(now = Date.now()) {
    const cutoff = now - config.staleSeconds * 1000;
    for (const d of repo.staleDevices(cutoff)) {
      const e = raiseStale(repo, d.id, config.staleSeconds, now);
      if (e) publishAlerts(d.id, [e]);
    }
  }

  function prune(now = Date.now()) {
    const day = 86400000;
    repo.prune({
      readingsBefore: now - config.retentionDays * day,
      demoBefore: now - day,
      eventsBefore: now - config.retentionDays * day,
      sessionsBefore: now,
    });
  }

  return { ingest, readingJson, alertJson, publishAlerts, checkStale, prune };
}
