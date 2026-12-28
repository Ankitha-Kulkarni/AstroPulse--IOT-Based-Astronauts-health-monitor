import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  pw TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS devices(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  demo INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen INTEGER,
  ts_channel TEXT,
  ts_read_key TEXT,
  ts_pulse INTEGER NOT NULL DEFAULT 1,
  ts_spo2 INTEGER NOT NULL DEFAULT 2,
  ts_gravity INTEGER NOT NULL DEFAULT 3,
  ts_last_entry INTEGER,
  ts_status TEXT
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
CREATE TABLE IF NOT EXISTS readings(
  id INTEGER PRIMARY KEY,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  hr INTEGER NOT NULL,
  spo2 INTEGER NOT NULL,
  g REAL
);
CREATE INDEX IF NOT EXISTS readings_dev_ts ON readings(device_id, ts);
CREATE TABLE IF NOT EXISTS active_alerts(
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  since INTEGER NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(device_id, key)
);
CREATE TABLE IF NOT EXISTS alert_events(
  id INTEGER PRIMARY KEY,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  severity TEXT NOT NULL,
  event TEXT NOT NULL,
  key TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS alert_events_dev ON alert_events(device_id, ts);
`;

const plain = (row) => (row ? { ...row } : null);
const plainAll = (rows) => rows.map((r) => ({ ...r }));

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  db.exec(SCHEMA);

  const p = (sql) => db.prepare(sql);
  const st = {
    insUser: p('INSERT INTO users(email,name,pw,created_at) VALUES(?,?,?,?)'),
    userByEmail: p('SELECT * FROM users WHERE email=?'),
    userById: p('SELECT * FROM users WHERE id=?'),
    setPw: p('UPDATE users SET pw=? WHERE id=?'),
    delUser: p('DELETE FROM users WHERE id=?'),

    insSession: p('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)'),
    sessionByHash: p('SELECT s.token_hash, s.expires_at, u.id AS uid, u.email, u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?'),
    delSession: p('DELETE FROM sessions WHERE token_hash=?'),
    delOtherSessions: p('DELETE FROM sessions WHERE user_id=? AND token_hash<>?'),
    delExpiredSessions: p('DELETE FROM sessions WHERE expires_at<?'),

    insDevice: p('INSERT INTO devices(user_id,name,key_hash,key_prefix,demo,created_at,ts_channel,ts_read_key,ts_pulse,ts_spo2,ts_gravity) VALUES(?,?,?,?,?,?,?,?,?,?,?)'),
    devicesByUser: p('SELECT * FROM devices WHERE user_id=? ORDER BY id'),
    deviceOf: p('SELECT * FROM devices WHERE id=? AND user_id=?'),
    deviceByKey: p('SELECT * FROM devices WHERE key_hash=?'),
    countDevices: p('SELECT COUNT(*) AS n FROM devices WHERE user_id=?'),
    updDevice: p('UPDATE devices SET name=?, ts_channel=?, ts_read_key=?, ts_pulse=?, ts_spo2=?, ts_gravity=?, ts_last_entry=? WHERE id=?'),
    setKey: p('UPDATE devices SET key_hash=?, key_prefix=? WHERE id=?'),
    delDevice: p('DELETE FROM devices WHERE id=?'),
    touch: p('UPDATE devices SET last_seen=MAX(COALESCE(last_seen,0),?) WHERE id=?'),
    tsDevices: p('SELECT * FROM devices WHERE ts_channel IS NOT NULL'),
    setTsState: p('UPDATE devices SET ts_last_entry=?, ts_status=? WHERE id=?'),
    setTsStatus: p('UPDATE devices SET ts_status=? WHERE id=?'),
    demoDevices: p('SELECT * FROM devices WHERE demo=1'),
    staleDevices: p('SELECT * FROM devices WHERE demo=0 AND last_seen IS NOT NULL AND last_seen<?'),

    insReading: p('INSERT INTO readings(device_id,ts,hr,spo2,g) VALUES(?,?,?,?,?)'),
    latest: p('SELECT * FROM readings WHERE device_id=? ORDER BY ts DESC, id DESC LIMIT 1'),
    recent: p('SELECT * FROM (SELECT * FROM readings WHERE device_id=? AND ts>=? AND ts<=? ORDER BY ts DESC, id DESC LIMIT ?) ORDER BY ts, id'),
    page: p('SELECT * FROM readings WHERE device_id=? AND ts>=? AND ts<=? AND id>? ORDER BY id LIMIT ?'),
    summary: p(`SELECT COUNT(*) AS n, MIN(hr) AS hrMin, AVG(hr) AS hrAvg, MAX(hr) AS hrMax,
                       MIN(spo2) AS spMin, AVG(spo2) AS spAvg, MAX(spo2) AS spMax,
                       AVG(g) AS gAvg, MAX(g) AS gMax, COUNT(g) AS gN
                FROM readings WHERE device_id=? AND ts>=?`),

    getActive: p('SELECT * FROM active_alerts WHERE device_id=? AND key=?'),
    listActive: p('SELECT * FROM active_alerts WHERE device_id=? ORDER BY since'),
    insActive: p('INSERT OR REPLACE INTO active_alerts(device_id,key,severity,message,since,acked) VALUES(?,?,?,?,?,0)'),
    updActive: p('UPDATE active_alerts SET severity=?, message=?, acked=? WHERE device_id=? AND key=?'),
    updActiveMsg: p('UPDATE active_alerts SET message=? WHERE device_id=? AND key=?'),
    delActive: p('DELETE FROM active_alerts WHERE device_id=? AND key=?'),
    ackActive: p('UPDATE active_alerts SET acked=1 WHERE device_id=? AND key=?'),
    insEvent: p('INSERT INTO alert_events(device_id,ts,severity,event,key,message) VALUES(?,?,?,?,?,?)'),
    events: p('SELECT ts,severity,event,key,message FROM alert_events WHERE device_id=? ORDER BY ts DESC, id DESC LIMIT ?'),
    eventsPage: p('SELECT * FROM alert_events WHERE device_id=? AND id>? ORDER BY id LIMIT ?'),

    pruneReadings: p('DELETE FROM readings WHERE ts<? AND device_id IN (SELECT id FROM devices WHERE demo=0)'),
    pruneDemoReadings: p('DELETE FROM readings WHERE ts<? AND device_id IN (SELECT id FROM devices WHERE demo=1)'),
    pruneEvents: p('DELETE FROM alert_events WHERE ts<?'),
  };

  return {
    db,
    close: () => db.close(),

    // users
    createUser: (email, name, pw, now) => Number(st.insUser.run(email, name, pw, now).lastInsertRowid),
    userByEmail: (email) => plain(st.userByEmail.get(email)),
    userById: (id) => plain(st.userById.get(id)),
    setPassword: (id, pw) => st.setPw.run(pw, id),
    deleteUser: (id) => st.delUser.run(id),

    // sessions
    createSession: (hash, userId, now, expires) => st.insSession.run(hash, userId, now, expires),
    sessionByHash: (hash) => plain(st.sessionByHash.get(hash)),
    deleteSession: (hash) => st.delSession.run(hash),
    deleteOtherSessions: (userId, keepHash) => st.delOtherSessions.run(userId, keepHash),

    // devices
    createDevice: (userId, name, keyHash, prefix, demo, now, ts) =>
      Number(st.insDevice.run(userId, name, keyHash, prefix, demo ? 1 : 0, now,
        ts?.channelId ?? null, ts?.readKey ?? null, ts?.pulseField ?? 1, ts?.spo2Field ?? 2, ts?.gravityField ?? 3).lastInsertRowid),
    devicesOf: (userId) => plainAll(st.devicesByUser.all(userId)),
    deviceOf: (id, userId) => plain(st.deviceOf.get(id, userId)),
    deviceByKeyHash: (hash) => plain(st.deviceByKey.get(hash)),
    deviceCount: (userId) => st.countDevices.get(userId).n,
    updateDevice: (d) => st.updDevice.run(d.name, d.ts_channel, d.ts_read_key, d.ts_pulse, d.ts_spo2, d.ts_gravity, d.ts_last_entry, d.id),
    setDeviceKey: (id, hash, prefix) => st.setKey.run(hash, prefix, id),
    deleteDevice: (id) => st.delDevice.run(id),
    touchDevice: (id, ts) => st.touch.run(ts, id),
    thingspeakDevices: () => plainAll(st.tsDevices.all()),
    setThingspeakState: (id, lastEntry, status) => st.setTsState.run(lastEntry, status, id),
    setThingspeakStatus: (id, status) => st.setTsStatus.run(status, id),
    demoDevices: () => plainAll(st.demoDevices.all()),
    staleDevices: (cutoff) => plainAll(st.staleDevices.all(cutoff)),

    // readings
    insertReading: (deviceId, ts, hr, spo2, g) => st.insReading.run(deviceId, ts, hr, spo2, g),
    latestReading: (deviceId) => plain(st.latest.get(deviceId)),
    recentReadings: (deviceId, from, to, limit) => plainAll(st.recent.all(deviceId, from, to, limit)),
    readingsPage: (deviceId, from, to, afterId, limit) => plainAll(st.page.all(deviceId, from, to, afterId, limit)),
    summary: (deviceId, since) => plain(st.summary.get(deviceId, since)),

    // alerts
    getActive: (deviceId, key) => plain(st.getActive.get(deviceId, key)),
    listActive: (deviceId) => plainAll(st.listActive.all(deviceId)),
    insertActive: (deviceId, key, severity, message, since) => st.insActive.run(deviceId, key, severity, message, since),
    updateActive: (deviceId, key, severity, message, acked) => st.updActive.run(severity, message, acked, deviceId, key),
    updateActiveMessage: (deviceId, key, message) => st.updActiveMsg.run(message, deviceId, key),
    deleteActive: (deviceId, key) => st.delActive.run(deviceId, key),
    ackActive: (deviceId, key) => Number(st.ackActive.run(deviceId, key).changes),
    insertEvent: (deviceId, ts, severity, event, key, message) => st.insEvent.run(deviceId, ts, severity, event, key, message),
    events: (deviceId, limit) => plainAll(st.events.all(deviceId, limit)),
    eventsPage: (deviceId, afterId, limit) => plainAll(st.eventsPage.all(deviceId, afterId, limit)),

    // maintenance
    prune: ({ readingsBefore, demoBefore, eventsBefore, sessionsBefore }) => {
      st.pruneReadings.run(readingsBefore);
      st.pruneDemoReadings.run(demoBefore);
      st.pruneEvents.run(eventsBefore);
      st.delExpiredSessions.run(sessionsBefore);
    },
  };
}
