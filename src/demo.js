/** Simulated mission for demo suits: ground, launch, orbit, re-entry. Only runs while someone is watching. */
const PHASES = [
  { ticks: 12, g: 1.0 },
  { ticks: 14, g: 4.2 },
  { ticks: 30, g: 0.02 },
  { ticks: 14, g: 4.9 },
];
const CYCLE = PHASES.reduce((s, p) => s + p.ticks, 0);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function createDemo({ repo, bus, pipeline, config }) {
  const states = new Map();
  let timer = null;

  function step(device) {
    const s = states.get(device.id) || { tick: 0, hr: 68, spo2: 97, g: 1 };
    states.set(device.id, s);
    s.tick++;
    let t = s.tick % CYCLE;
    let phase = PHASES[0];
    for (const p of PHASES) { if (t < p.ticks) { phase = p; break; } t -= p.ticks; }

    s.g += (phase.g - s.g) * 0.4 + (Math.random() - 0.5) * (phase.g > 2 ? 0.5 : 0.04);
    s.g = clamp(s.g, 0, 7);
    s.hr += (66 + Math.min(s.g, 5) * 6 - s.hr) * 0.12 + (Math.random() - 0.5) * 3;
    s.hr = clamp(s.hr, 48, 125);
    s.spo2 += (Math.random() - 0.5) * 1.2 + (97 - s.spo2) * 0.05;
    s.spo2 = clamp(s.spo2, 85, 99);
    if (s.tick % 25 === 0 && Math.random() < 0.5) s.spo2 = 86 + Math.random() * 2;

    pipeline.ingest(device, { ts: Date.now(), hr: Math.round(s.hr), spo2: Math.round(s.spo2), g: +s.g.toFixed(2) });
  }

  return {
    start() {
      timer = setInterval(() => {
        for (const d of repo.demoDevices()) if (bus.count(d.id) > 0) step(d);
      }, config.demoTickMs);
      timer.unref();
    },
    stop() { clearInterval(timer); },
    forget: (id) => states.delete(id),
  };
}
