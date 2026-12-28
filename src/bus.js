/** Tiny pub/sub that fans server-sent events out to connected dashboards. */
export function createBus() {
  const subs = new Map(); // deviceId -> Set<res>
  let timer = null;

  const heartbeat = () => {
    for (const set of subs.values()) for (const res of set) res.write(': ping\n\n');
  };

  return {
    subscribe(deviceId, res) {
      if (!subs.has(deviceId)) subs.set(deviceId, new Set());
      subs.get(deviceId).add(res);
      res.on('close', () => {
        const set = subs.get(deviceId);
        if (set) { set.delete(res); if (!set.size) subs.delete(deviceId); }
      });
    },
    publish(deviceId, event, data) {
      const set = subs.get(deviceId);
      if (!set) return;
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const res of set) res.write(frame);
    },
    count: (deviceId) => subs.get(deviceId)?.size || 0,
    start() { timer = setInterval(heartbeat, 20000); timer.unref(); },
    stop() {
      clearInterval(timer);
      for (const set of subs.values()) for (const res of set) res.end();
      subs.clear();
    },
  };
}
