/**
 * Optional bridge: pulls new entries from a ThingSpeak channel into the same
 * pipeline as direct uploads, so history, alerts and exports all work the same.
 */
export function createThingSpeakBridge({ repo, pipeline, config, fetchImpl = fetch }) {
  let timer = null;
  let running = false;

  function parse(feed, d) {
    const val = (n) => (n > 0 ? parseFloat(feed[`field${n}`]) : NaN);
    const hr = val(d.ts_pulse), spo2 = val(d.ts_spo2), g = val(d.ts_gravity);
    const ts = Date.parse(feed.created_at);
    if (!Number.isFinite(hr) || !Number.isFinite(spo2) || !Number.isFinite(ts)) return null;
    if (hr < 20 || hr > 300 || spo2 < 50 || spo2 > 100) return null;
    return { ts, hr: Math.round(hr), spo2: Math.round(spo2), g: Number.isFinite(g) && g >= 0 && g <= 30 ? g : null };
  }

  async function syncDevice(d) {
    const key = d.ts_read_key ? `&api_key=${encodeURIComponent(d.ts_read_key)}` : '';
    const url = `${config.thingspeakBase}/channels/${encodeURIComponent(d.ts_channel)}/feeds.json?results=${d.ts_last_entry ? 30 : 100}${key}`;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(res.status === 400 || res.status === 404 ? 'Channel not found or key rejected' : `HTTP ${res.status}`);
      const data = await res.json();
      const fresh = (data.feeds || []).filter((f) => Number(f.entry_id) > (d.ts_last_entry || 0));
      let last = d.ts_last_entry || 0;
      let skipped = 0;
      fresh.forEach((f, i) => {
        const r = parse(f, d);
        last = Math.max(last, Number(f.entry_id));
        if (!r) { skipped++; return; }
        const newest = i === fresh.length - 1;
        const recent = Date.now() - r.ts < 5 * 60 * 1000;
        pipeline.ingest(d, r, { evaluate: newest && recent, publish: newest });
      });
      let status = 'OK';
      if (!fresh.length && !d.ts_last_entry) status = 'Connected, no data yet';
      if (skipped && skipped === fresh.length) status = 'Entries have no valid pulse or SpO2 value. Check the field numbers.';
      repo.setThingspeakState(d.id, last || null, status);
    } catch (e) {
      repo.setThingspeakStatus(d.id, `Error: ${e.message}`.slice(0, 160));
    }
  }

  async function syncAll() {
    if (running) return;
    running = true;
    try {
      for (const d of repo.thingspeakDevices()) await syncDevice(d);
    } finally { running = false; }
  }

  return {
    syncAll, syncDevice,
    start() { timer = setInterval(syncAll, config.thingspeakPollMs); timer.unref(); setTimeout(syncAll, 1500).unref(); },
    stop() { clearInterval(timer); },
  };
}
